import type { DesktopBrowserPresentationManager } from "../browser/browser-presentation.js";
import type { BaseWindow, WebContents } from "electron";
import { browserSiteDomain, browserSiteFromUrl } from "@opensteer/browser-profile/source-state";
import type {
  DesktopHostedPasskeyAnswer,
  DesktopHostedPasskeyCancel,
  DesktopHostedPasskeyRequest,
} from "@opensteer/protocol/desktop";
import {
  NormalizedPasskeyCreationOptionsJSONSchema,
  NormalizedPasskeyRequestOptionsJSONSchema,
  PasskeyOutcomeSchema,
  PublicKeyCredentialCreationOptionsJSONSchema,
  PublicKeyCredentialRequestOptionsJSONSchema,
  passkeyBytesToJSON,
  type BrowserPasskeyRequest,
  type BrowserPasskeyMessage,
} from "@opensteer/protocol/passkeys";
import {
  buildAuthenticationResponseJSON,
  buildRegistrationResponseJSON,
  resolveRpId,
} from "@opensteer/browser-runtime-core/passkeys";
import { passkeyClientDataMatches } from "@opensteer/browser-runtime-core/passkey-relay";
import type {
  DesktopBrowserControlObservation,
  DesktopHostTransport,
} from "../connections/host-transport.js";
import { isKeyWindow } from "../app/key-window.js";
import type { NativePasskeys } from "./native-passkeys.js";

const hostedPasskeyMaxBytes = 65_536;
const hostedPasskeyMinTimeoutMs = 1_000;
const hostedPasskeyMaxTimeoutMs = 300_000;

interface Socket {
  readonly ownerId: number;
  readonly sessionId: DesktopBrowserControlObservation["sessionId"];
  surfaceId: string | null;
  native: boolean;
  consumerToken: string | null;
}
type Request = Extract<
  BrowserPasskeyMessage,
  { type: "browser.passkey.request" | "browser.passkey.offer" }
>;
interface Pending {
  readonly presentation: object | "streamed";
  readonly connectionId: string;
  readonly ownerId: number;
  request: Request;
  claimed: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly controller: AbortController;
}
interface HostedActive {
  readonly ownerId: number;
  readonly frameId: string;
  readonly requestId: string;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
}
type ActiveNativeOperation =
  | { readonly kind: "local"; readonly pending: Pending }
  | { readonly kind: "hosted"; readonly hosted: HostedActive };

interface Options {
  readonly presentations: Pick<
    DesktopBrowserPresentationManager,
    "passkeyBinding" | "observePasskeyPresentation"
  >;
  readonly native: NativePasskeys;
  readonly ownOrigins: () => readonly string[];
  readonly refreshOwnOrigins?: () => Promise<void>;
  readonly hasBrowserFrame?: (windowId: number, frameId: string) => boolean;
  readonly browserFrameOrigin?: (windowId: number, frameId: string) => string | null;
  readonly windowForContents: (contents: WebContents) => BaseWindow | null;
  readonly transport: Pick<DesktopHostTransport, "observeBrowserControl" | "sendBrowserControl">;
}

function committedOriginMatches(committedUrl: string, origin: string): boolean {
  try {
    const committed = new URL(committedUrl);
    return (
      committed.protocol === "https:" &&
      !committed.username &&
      !committed.password &&
      committed.origin === origin
    );
  } catch {
    return false;
  }
}

function ownOriginSiteKey(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return browserSiteDomain(browserSiteFromUrl(trimmed)).toLowerCase();
  } catch {
    try {
      const parsed = new URL(
        /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`,
      );
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
        return null;
      }
      return parsed.hostname.toLowerCase();
    } catch {
      return null;
    }
  }
}

/** A Home on a bare name, such as https://nas, has no site of its own and is compared by its name. */
export function matchesOwnOrigin(own: string, targetOrigin: string): boolean {
  const targetKey = ownOriginSiteKey(targetOrigin);
  if (!targetKey) return true;
  const ownKey = ownOriginSiteKey(own);
  return ownKey !== null && ownKey === targetKey;
}

/** Main owns every request before the renderer sees it, on its admitted control socket. */
export class DesktopPasskeyRequests {
  readonly #options: Options;
  readonly #sockets = new Map<string, Socket>();
  readonly #windows = new Map<number, { contents: WebContents; dispose(): void }>();
  readonly #pending = new Map<string, Pending>();
  // One in-flight native passkey authorization across the whole app (all local
  // and hosted tabs, sessions, and windows).
  #activeNative: ActiveNativeOperation | null = null;
  readonly #unsubscribe: () => void;
  readonly #unsubscribePresentation: () => void;
  constructor(options: Options) {
    this.#options = options;
    this.#unsubscribePresentation = options.presentations.observePasskeyPresentation(() => {
      for (const pending of this.#pending.values()) if (!this.#live(pending)) this.#cancel(pending);
    });
    this.#unsubscribe = options.transport.observeBrowserControl((event) => this.#observe(event));
  }
  available(): boolean {
    return this.#options.native.available();
  }
  attachWindow(window: BaseWindow & { readonly webContents: WebContents }): void {
    const contents = window.webContents;
    const cancelHosted = () => {
      this.#cancelHostedForOwner(contents.id);
    };
    const cancelNative = () => {
      cancelHosted();
      const active = this.#activeNative;
      if (active?.kind === "local" && active.pending.ownerId === contents.id)
        this.#cancel(active.pending);
    };
    const cancel = () => {
      cancelHosted();
      for (const pending of this.#pending.values())
        if (pending.ownerId === contents.id) this.#cancel(pending);
      for (const socket of this.#sockets.values())
        if (socket.ownerId === contents.id) socket.surfaceId = null;
    };
    const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) cancel();
    };
    const dispose = () => {
      cancel();
      contents.off("did-start-navigation", navigation);
      contents.off("render-process-gone", cancel);
      contents.off("destroyed", dispose);
      window.off("hide", cancelNative);
      window.off("minimize", cancelNative);
      window.off("closed", dispose);
      this.#windows.delete(contents.id);
    };
    this.#windows.set(contents.id, { contents, dispose });
    contents.on("did-start-navigation", navigation);
    contents.on("render-process-gone", cancel);
    contents.once("destroyed", dispose);
    // Cancel a running ceremony if the window hides or minimizes; do NOT cancel
    // on blur because macOS's Touch ID sheet takes key focus while open.
    window.on("hide", cancelNative);
    window.on("minimize", cancelNative);
    window.once("closed", dispose);
  }
  async performHosted(
    contents: WebContents,
    input: DesktopHostedPasskeyRequest,
  ): Promise<DesktopHostedPasskeyAnswer> {
    if (!this.available()) return { errorName: "NotAllowedError" };
    if (this.#windows.get(contents.id)?.contents !== contents)
      return { errorName: "NotAllowedError" };
    if (!this.#hasBrowserFrame(contents.id, input.frameId)) return { errorName: "NotAllowedError" };
    const window = this.#window(contents);
    if (!window || !isKeyWindow(window)) return { errorName: "NotAllowedError" };
    if (!committedOriginMatches(input.committedUrl, input.origin))
      return { errorName: "NotAllowedError" };
    const resolved = resolveRpId(input.origin, input.rpId);
    if ("error" in resolved || resolved.rpId !== input.rpId) return { errorName: "SecurityError" };
    if (this.#activeNative !== null) return { errorName: "NotAllowedError" };

    // Bound options payload size before schema parsing.
    try {
      if (Buffer.byteLength(JSON.stringify(input.options), "utf8") > hostedPasskeyMaxBytes)
        return { errorName: "NotAllowedError" };
    } catch {
      return { errorName: "NotAllowedError" };
    }

    const timeoutMs = Math.max(
      hostedPasskeyMinTimeoutMs,
      Math.min(hostedPasskeyMaxTimeoutMs, Math.round(input.timeoutMs)),
    );
    const deadline = Date.now() + timeoutMs;
    const controller = new AbortController();
    const hosted: HostedActive = {
      ownerId: contents.id,
      frameId: input.frameId,
      requestId: input.requestId,
      controller,
      timer: setTimeout(() => {
        if (this.#activeNative?.kind === "hosted" && this.#activeNative.hosted === hosted)
          this.#cancelHosted(hosted);
      }, timeoutMs),
    };
    hosted.timer.unref();
    // Claim the global one-at-a-time lock synchronously before any await.
    this.#activeNative = { kind: "hosted", hosted };

    try {
      if (this.#options.refreshOwnOrigins) await this.#options.refreshOwnOrigins();
      if (
        this.#activeNative?.kind !== "hosted" ||
        this.#activeNative.hosted !== hosted ||
        controller.signal.aborted
      )
        return { errorName: "AbortError" };
      const liveWindow = this.#window(contents);
      const liveFrameOrigin =
        this.#options.browserFrameOrigin?.(contents.id, input.frameId) ?? null;
      if (
        !liveWindow ||
        !isKeyWindow(liveWindow) ||
        !this.#hasBrowserFrame(contents.id, input.frameId)
      )
        return { errorName: "NotAllowedError" };
      if (
        (liveFrameOrigin !== null && matchesOwnOrigin(liveFrameOrigin, input.origin)) ||
        this.#options.ownOrigins().some((own) => matchesOwnOrigin(own, input.origin))
      )
        return { errorName: "NotAllowedError" };

      const common = {
        operationId: `hosted:${input.frameId}:${input.requestId}`,
        rpId: input.rpId,
        origin: input.origin,
        deadline,
        window: liveWindow,
      };
      let nativeInput: Parameters<NativePasskeys["perform"]>[0];
      let credPropsRequested = false;
      let requiredAttachment: "platform" | "cross-platform" | undefined;
      if (input.op === "create") {
        const parsed = PublicKeyCredentialCreationOptionsJSONSchema.parse(input.options);
        credPropsRequested = Boolean(parsed.extensions.credProps);
        requiredAttachment = parsed.authenticatorSelection.authenticatorAttachment;
        nativeInput = {
          ...common,
          op: "create",
          options: { ...parsed, attestation: "none" },
        };
      } else {
        const parsed = PublicKeyCredentialRequestOptionsJSONSchema.parse(input.options);
        nativeInput = { ...common, op: "get", options: parsed };
      }

      const outcome = await this.#options.native.perform(nativeInput, controller.signal);
      if (
        this.#activeNative?.kind !== "hosted" ||
        this.#activeNative.hosted !== hosted ||
        controller.signal.aborted ||
        Date.now() > deadline ||
        !this.#window(contents) ||
        !this.#hasBrowserFrame(contents.id, input.frameId) ||
        (this.#options.browserFrameOrigin &&
          this.#options.browserFrameOrigin(contents.id, input.frameId) !== liveFrameOrigin)
      )
        return { errorName: "AbortError" };

      if (outcome.kind === "refused") return { errorName: outcome.error };
      if (!passkeyClientDataMatches(nativeInput, outcome)) return { errorName: "NotAllowedError" };
      if (
        input.op === "create" &&
        requiredAttachment !== undefined &&
        outcome.authenticatorAttachment !== requiredAttachment
      )
        return { errorName: "NotAllowedError" };

      const payload =
        outcome.kind === "created"
          ? buildRegistrationResponseJSON(outcome, { credProps: credPropsRequested })
          : buildAuthenticationResponseJSON(outcome);
      const responseJson = JSON.stringify(payload);
      if (Buffer.byteLength(responseJson, "utf8") > hostedPasskeyMaxBytes)
        return { errorName: "NotAllowedError" };
      return { responseJson };
    } catch {
      return { errorName: "NotAllowedError" };
    } finally {
      clearTimeout(hosted.timer);
      if (this.#activeNative?.kind === "hosted" && this.#activeNative.hosted === hosted)
        this.#activeNative = null;
    }
  }
  cancelHosted(contents: WebContents, input: DesktopHostedPasskeyCancel): void {
    if (this.#activeNative?.kind !== "hosted") return;
    const hosted = this.#activeNative.hosted;
    if (
      hosted.ownerId === contents.id &&
      hosted.frameId === input.frameId &&
      (input.requestId === undefined || hosted.requestId === input.requestId)
    )
      this.#cancelHosted(hosted);
  }
  cancelHostedFrame(windowId: number, frameId: string): void {
    if (this.#activeNative?.kind !== "hosted") return;
    const hosted = this.#activeNative.hosted;
    if (hosted.ownerId === windowId && hosted.frameId === frameId) this.#cancelHosted(hosted);
  }
  #cancelHostedForOwner(ownerId: number): void {
    if (this.#activeNative?.kind === "hosted" && this.#activeNative.hosted.ownerId === ownerId)
      this.#cancelHosted(this.#activeNative.hosted);
  }
  #hasBrowserFrame(windowId: number, frameId: string): boolean {
    if (this.#options.browserFrameOrigin) {
      return this.#options.browserFrameOrigin(windowId, frameId) !== null;
    }
    return Boolean(this.#options.hasBrowserFrame?.(windowId, frameId));
  }
  #cancelHosted(hosted: HostedActive): void {
    clearTimeout(hosted.timer);
    if (this.#activeNative?.kind === "hosted" && this.#activeNative.hosted === hosted)
      this.#activeNative = null;
    hosted.controller.abort();
  }
  #observe(event: DesktopBrowserControlObservation): void {
    if (event.type === "admitted") {
      this.#sockets.set(event.connectionId, {
        ownerId: event.ownerId,
        sessionId: event.sessionId,
        surfaceId: null,
        native: false,
        consumerToken: null,
      });
      return;
    }
    const socket = this.#sockets.get(event.connectionId);
    if (!socket || socket.ownerId !== event.ownerId) return;
    if (event.type === "closed") {
      for (const pending of this.#pending.values())
        if (pending.connectionId === event.connectionId) this.#cancel(pending);
      this.#sockets.delete(event.connectionId);
      return;
    }
    if (event.type === "presentation") {
      // One kept ready beside the tab shown presents nothing.
      socket.surfaceId = event.selected === false ? null : event.surfaceId;
      for (const pending of this.#pending.values())
        if (
          pending.connectionId === event.connectionId &&
          pending.request.surfaceId !== socket.surfaceId
        )
          this.#cancel(pending);
      return;
    }
    if (event.type !== "message") return;
    const message = event.message;
    if (message.type === "browser.snapshot") {
      socket.native = message.passkeys === "native" && this.available();
      socket.consumerToken = message.passkeyConsumerToken ?? null;
      return;
    }
    if (message.type === "browser.passkey.withdrawn") {
      const pending = this.#pending.get(this.#key(event.connectionId, message.requestId));
      if (pending?.connectionId === event.connectionId) this.#settle(pending);
      return;
    }
    if (message.type !== "browser.passkey.request" && message.type !== "browser.passkey.offer")
      return;
    if (!socket.native && message.type === "browser.passkey.offer") return;
    const presentation = this.#options.presentations.passkeyBinding(
      event.ownerId,
      event.sessionId,
      message.surfaceId,
    );
    if (
      !socket.native ||
      presentation === null ||
      socket.surfaceId !== message.surfaceId ||
      message.deadline <= Date.now() ||
      !this.#windows.has(event.ownerId)
    ) {
      this.#send(event.ownerId, event.connectionId, {
        type: "passkey.cancel",
        requestId: message.requestId,
      });
      return;
    }
    const previous = this.#pending.get(this.#key(event.connectionId, message.requestId));
    if (previous) {
      if (
        previous.connectionId !== event.connectionId ||
        previous.request.type !== "browser.passkey.offer" ||
        !previous.claimed ||
        message.type !== "browser.passkey.request" ||
        previous.request.deadline !== message.deadline ||
        previous.request.rpId !== message.rpId ||
        previous.request.op !== message.op ||
        previous.request.surfaceId !== message.surfaceId
      )
        return;
      previous.request = message;
      void this.#perform(previous, message);
      return;
    }
    if (
      message.type === "browser.passkey.request" &&
      (typeof message.cause !== "object" || message.cause.person !== socket.consumerToken)
    ) {
      this.#send(event.ownerId, event.connectionId, {
        type: "passkey.cancel",
        requestId: message.requestId,
      });
      return;
    }
    const pending: Pending = {
      presentation,
      connectionId: event.connectionId,
      ownerId: event.ownerId,
      request: message,
      claimed: false,
      controller: new AbortController(),
      timer: setTimeout(
        () => this.#cancel(pending),
        Math.max(0, Math.min(600_000, message.deadline - Date.now())),
      ),
    };
    pending.timer.unref();
    this.#pending.set(this.#key(event.connectionId, message.requestId), pending);
    if (message.type === "browser.passkey.request") void this.#perform(pending, message);
  }
  async present(contents: WebContents, requestId: string): Promise<void> {
    const matches = [...this.#pending.values()].filter(
      (request) => request.ownerId === contents.id && request.request.requestId === requestId,
    );
    const pending = matches.length === 1 ? matches[0] : undefined;
    if (
      !pending ||
      pending.ownerId !== contents.id ||
      this.#windows.get(contents.id)?.contents !== contents ||
      !this.#live(pending) ||
      !this.#window(contents)
    )
      throw new Error("This passkey request is no longer presented.");
    if (pending.request.type === "browser.passkey.offer" && !pending.claimed) {
      pending.claimed = true;
      if (!this.#send(contents.id, pending.connectionId, { type: "passkey.claim", requestId })) {
        this.#settle(pending);
        throw new Error("The passkey connection ended.");
      }
    }
  }
  #key(connectionId: string, requestId: string): string {
    return JSON.stringify([connectionId, requestId]);
  }
  #window(contents: WebContents): BaseWindow | null {
    const window = this.#options.windowForContents(contents);
    return window && !window.isDestroyed() ? window : null;
  }
  #live(pending: Pending): boolean {
    const socket = this.#sockets.get(pending.connectionId);
    return (
      this.#pending.get(this.#key(pending.connectionId, pending.request.requestId)) === pending &&
      socket?.native === true &&
      this.#options.presentations.passkeyBinding(
        pending.ownerId,
        socket.sessionId,
        pending.request.surfaceId,
      ) === pending.presentation &&
      socket.surfaceId === pending.request.surfaceId &&
      Date.now() < pending.request.deadline
    );
  }
  async #perform(pending: Pending, request: BrowserPasskeyRequest): Promise<void> {
    if (this.#activeNative !== null) {
      this.#cancel(pending);
      return;
    }
    this.#activeNative = { kind: "local", pending };
    try {
      if (this.#options.refreshOwnOrigins) await this.#options.refreshOwnOrigins();
      const contents = this.#windows.get(pending.ownerId)?.contents;
      const window = contents && this.#window(contents);
      if (
        !window ||
        !isKeyWindow(window) ||
        !this.#live(pending) ||
        this.#options.ownOrigins().some((own) => matchesOwnOrigin(own, request.origin))
      ) {
        this.#cancel(pending);
        return;
      }
      const resolved = resolveRpId(request.origin, request.rpId);
      if ("error" in resolved || resolved.rpId !== request.rpId) {
        this.#cancel(pending);
        return;
      }
      const common = {
        operationId: request.requestId,
        rpId: request.rpId,
        origin: request.origin,
        deadline: request.deadline,
        window,
      };
      const input =
        request.op === "create"
          ? {
              ...common,
              op: "create" as const,
              options: NormalizedPasskeyCreationOptionsJSONSchema.parse(request.options),
            }
          : {
              ...common,
              op: "get" as const,
              options: NormalizedPasskeyRequestOptionsJSONSchema.parse(request.options),
            };
      const outcome = await this.#options.native.perform(input, pending.controller.signal);
      if (!this.#live(pending)) return;
      const wire = PasskeyOutcomeSchema.parse(
        passkeyBytesToJSON(
          passkeyClientDataMatches(input, outcome)
            ? outcome
            : { kind: "refused", error: "NotAllowedError" },
        ),
      );
      this.#settle(pending);
      this.#send(pending.ownerId, pending.connectionId, {
        type: "passkey.respond",
        requestId: request.requestId,
        outcome: wire,
      });
    } catch {
      this.#cancel(pending);
    } finally {
      if (this.#activeNative?.kind === "local" && this.#activeNative.pending === pending)
        this.#activeNative = null;
    }
  }
  #send(
    ownerId: number,
    connectionId: string,
    message: Parameters<DesktopHostTransport["sendBrowserControl"]>[2],
  ): boolean {
    try {
      this.#options.transport.sendBrowserControl(ownerId, connectionId, message);
      return true;
    } catch {
      return false;
    }
  }
  #settle(pending: Pending): void {
    if (this.#pending.get(this.#key(pending.connectionId, pending.request.requestId)) !== pending)
      return;
    this.#pending.delete(this.#key(pending.connectionId, pending.request.requestId));
    if (this.#activeNative?.kind === "local" && this.#activeNative.pending === pending)
      this.#activeNative = null;
    clearTimeout(pending.timer);
    pending.controller.abort();
  }
  #cancel(pending: Pending): void {
    if (!this.#pending.has(this.#key(pending.connectionId, pending.request.requestId))) return;
    this.#settle(pending);
    this.#send(pending.ownerId, pending.connectionId, {
      type: "passkey.cancel",
      requestId: pending.request.requestId,
    });
  }
  dispose(): void {
    this.#unsubscribe();
    this.#unsubscribePresentation();
    if (this.#activeNative?.kind === "hosted") this.#cancelHosted(this.#activeNative.hosted);
    for (const pending of this.#pending.values()) this.#cancel(pending);
    for (const window of this.#windows.values()) window.dispose();
    this.#sockets.clear();
  }
}
