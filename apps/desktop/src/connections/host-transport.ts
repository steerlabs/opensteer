import { expectedMutationSessionHeader } from "@opensteer/protocol";
import { forEachBoundedResponseChunk, readBoundedResponse } from "@opensteer/shared/boundedJson";
import { streamBoundedResponse } from "@opensteer/shared/responseStream";
import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { attachmentMaxBytes, presenceHeader, type DeploymentId } from "@opensteer/core";
import {
  hostApi,
  hostApiCurrentHeader,
  hostApiVersionHeader,
  type HostApiCommandInput,
  type HostApiCommandOutput,
  fileTransferHeadersTimeoutMs,
} from "@opensteer/protocol";
import type {
  HostAttachment,
  HostSessionRecovery,
  SelectedAttachment,
} from "@opensteer/client/auth";
import {
  bufferedHostResponseTimeoutMs,
  classifyClientFailure,
  HostCapacityError,
  HostTransport,
  HostTransportError,
  HostRouteUnavailableError,
  type DeploymentCatalogStore,
  type HostCredentialProvider,
  type HostNetwork,
  type HostNetworkSocket,
} from "@opensteer/client/connections";
import {
  DesktopCancelHostRequestInputSchema,
  DesktopCloseHostWebSocketInputSchema,
  DesktopDeploymentSelectionSchema,
  desktopHostRequestIdHeader,
  desktopBrowserParentHeader,
  isDesktopUiOrigin,
  DesktopHostRequestIdSchema,
  DesktopHostTransportErrorCodeSchema,
  type DesktopHostTransportErrorCode,
  desktopHostTransportErrorHeader,
  DesktopHostWebSocketCommandSchema,
  isDesktopHostUploadPath,
  DesktopHostWebSocketEventSchema,
  DesktopOpenHostWebSocketInputSchema,
  DesktopOpenHostWebSocketResultSchema,
  DesktopSelectDeploymentInputSchema,
  DesktopSetDeploymentRouteInputSchema,
  type DesktopDeploymentSelection,
  type DesktopHostWebSocketEvent,
} from "@opensteer/protocol/desktop";
import { desktopLocalHostRuntime, type DesktopAccessProjection } from "./access-projection.js";
import type { PersonalHostRuntimeSource } from "../supervisor/personal-host-runtime.js";
import {
  BrowserClientMessageSchema,
  BrowserServerMessageSchema,
  BrowserSessionIdSchema,
  type BrowserSessionId,
  type BrowserClientMessage,
  type BrowserServerMessage,
} from "@opensteer/protocol/browser";
import {
  PersonalResourceRevisionsSchema,
  type PersonalResourceKind,
} from "@opensteer/protocol/resources";

const RealtimeResourceFrameSchema = z.object({
  type: z.literal("host.resource"),
  revisions: PersonalResourceRevisionsSchema,
});

export interface DesktopBrowserSocketObservation {
  readonly connectionId: string;
  readonly ownerId: number;
  readonly sessionId: BrowserSessionId;
  readonly mode: "control";
  readonly type: "admitted" | "closed";
  readonly code?: number;
}

export type DesktopBrowserControlObservation =
  | DesktopBrowserSocketObservation
  | (Omit<DesktopBrowserSocketObservation, "type"> &
      (
        | { readonly type: "message"; readonly message: BrowserServerMessage }
        | {
            readonly type: "presentation";
            readonly surfaceId: string | null;
            readonly selected?: boolean;
          }
      ));

const forwardedMethods = ["DELETE", "GET", "PATCH", "POST", "PUT"];
// The Host's own body limits: Fastify's default for JSON, and its binary routes'.
const maximumJsonRequestBytes = 1_024 * 1_024;
const requestBodyStallTimeoutMs = 20_000;
const maximumEarlyCancellations = 64;
const maximumCommandResponseBytes = 1_024 * 1_024;
const forwardedRequestHeaders = {
  accept: "accept",
  "content-type": "contentType",
  "idempotency-key": "idempotencyKey",
  [hostApiVersionHeader]: "apiVersion",
  [hostApiCurrentHeader]: "apiCurrent",
} as const;
// Only what the bundled UI reads; cookies and transfer framing stay in main.
const forwardedResponseHeaders = [
  "cache-control",
  "content-disposition",
  "content-type",
  "etag",
  "last-modified",
  "retry-after",
  "x-opensteer-file-name",
  "x-opensteer-file-size",
  "x-opensteer-file-truncated",
];
// WHATWG WebSocket clients may send only normal closure or application codes.
const invalidHostFrameCloseCode = 4_002;
const consumerUnavailableCloseCode = 4_011;

type SocketEndInitiator =
  "network" | "renderer" | "deployment-changed" | "owner-gone" | "undeliverable";

interface OwnedSocket {
  readonly network: HostNetworkSocket;
  readonly transport: HostTransport;
  readonly ownerId: number;
  readonly end: (code: number, reason: string, initiator: SocketEndInitiator) => void;
  readonly passkeyConsumer: (surfaceId: string) => string | null;
  readonly viewerConsumer: (surfaceId: string) => string | null;
  readonly diagnoseTarget: (data: string | Uint8Array) => void;
}

type OutboundSocketEvent = DesktopHostWebSocketEvent extends infer Event
  ? Event extends { readonly connectionId: string }
    ? Omit<Event, "connectionId">
    : never
  : never;

/**
 * The Desktop's face of the shared transport: the Electron IPC envelopes, the
 * renderer that owns each socket, and the projection of the catalog that only
 * this application has, over the request, socket and fence ownership every
 * Opensteer client shares.
 *
 * Owner ids are `WebContents` ids. They are the whole reason this layer exists
 * rather than living in `@opensteer/client`: one main process serves several
 * renderers, so a socket belongs to exactly one of them and dies with it.
 */
export class DesktopHostTransport extends HostTransport {
  readonly #withPreparedEnrollment:
    | (<T>(
        deploymentId: DeploymentId,
        command: HostApiCommandInput,
        operation: () => Promise<T>,
      ) => Promise<T>)
    | undefined;
  readonly #observeCommand:
    | ((
        deploymentId: DeploymentId,
        command: HostApiCommandInput,
        result: HostApiCommandOutput,
      ) => Promise<void>)
    | undefined;
  readonly #surfaceDiagnosticKey = randomBytes(32);
  readonly #log:
    ((event: string, fields: Record<string, string | number | boolean>) => void) | undefined;
  readonly #catalog: Pick<DeploymentCatalogStore, "load" | "select" | "setPreferredEndpoint">;
  readonly #summaries = new Map<DeploymentId, HostTransport>();
  readonly #summaryOptions: ConstructorParameters<typeof HostTransport>[0];
  readonly #unsubscribeCatalog: () => void;
  readonly #projection: Pick<DesktopAccessProjection, "read">;
  readonly #sockets = new Map<string, OwnedSocket>();
  readonly #browserControlListeners = new Set<(event: DesktopBrowserControlObservation) => void>();
  readonly #browserSocketListeners = new Set<(event: DesktopBrowserSocketObservation) => void>();
  readonly #realtimeSocketListeners = new Set<
    (event: {
      readonly type: "opened" | "closed";
      readonly connectionId: string;
      readonly ownerId: number;
      readonly deploymentId: DeploymentId;
    }) => void
  >();
  readonly #realtimeResourceListeners = new Set<
    (event: {
      readonly deploymentId: DeploymentId;
      readonly kinds: readonly PersonalResourceKind[];
    }) => void
  >();
  readonly #ownerGenerations = new Map<number, number>();
  readonly #socketGenerations = new WeakMap<HostTransport, number>();
  readonly #forwarded = new Map<string, AbortController>();
  readonly #inflightSettled = new Map<string, Promise<void>>();
  /** Post-headers stream failures keyed by request id so the renderer recovers typed cancels. */
  readonly #streamErrors = new Map<string, DesktopHostTransportErrorCode>();
  /** Bumped when a Deployment's session changes; a request admitted before it isn't sent. */
  readonly #sessionEpochs = new Map<DeploymentId, number>();
  /** A cancel can overtake its request on the way to main. */
  readonly #cancelledEarly = new Set<string>();
  #selectedDeploymentId: DeploymentId | null = null;
  #disposed = false;

  constructor(options: {
    readonly catalog: Pick<
      DeploymentCatalogStore,
      "load" | "select" | "setPreferredEndpoint" | "subscribe"
    >;
    readonly credentials?: HostCredentialProvider;
    readonly localRuntime: PersonalHostRuntimeSource;
    readonly network: HostNetwork;
    readonly log?: (event: string, fields: Record<string, string | number | boolean>) => void;
    readonly projection: Pick<DesktopAccessProjection, "read">;
    readonly sessions?: HostSessionRecovery;
    readonly pinnedSessions?: (attachment: HostAttachment) => HostSessionRecovery;
    readonly withPreparedEnrollment?: <T>(
      deploymentId: DeploymentId,
      command: HostApiCommandInput,
      operation: () => Promise<T>,
    ) => Promise<T>;
    readonly observeCommand?: (
      deploymentId: DeploymentId,
      command: HostApiCommandInput,
      result: HostApiCommandOutput,
    ) => Promise<void>;
  }) {
    super({
      catalog: options.catalog,
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      localRuntime: {
        current: async () => desktopLocalHostRuntime(await options.localRuntime.current()),
      },
      network: options.network,
      ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    });
    this.#observeCommand = options.observeCommand;
    this.#withPreparedEnrollment = options.withPreparedEnrollment;
    this.#summaryOptions = {
      catalog: options.catalog,
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      localRuntime: {
        current: async () => desktopLocalHostRuntime(await options.localRuntime.current()),
      },
      network: options.network,
      ...(options.pinnedSessions === undefined ? {} : { sessions: options.pinnedSessions }),
    };
    this.#unsubscribeCatalog = options.catalog.subscribe(() => {
      for (const summary of this.#summaries.values()) void summary.current().catch(() => undefined);
    });
    this.#log = options.log;
    this.#catalog = options.catalog;
    this.#projection = options.projection;
  }

  /** Refreshes the attachment fence and republishes the catalog projection. */
  async selection(): Promise<DesktopDeploymentSelection> {
    try {
      await this.refreshSelection();
    } catch (error) {
      if (!(error instanceof HostRouteUnavailableError)) throw error;
      // The fence has released the old route; its absence is a place status,
      // not a failure to read the Account directory or publish other places.
    }
    const projection = await this.#projection.read();
    return DesktopDeploymentSelectionSchema.parse({
      deployments: projection.deployments.map(
        ({
          capabilities: _capabilities,
          currentApiVersion: _currentApiVersion,
          accountOwner: _accountOwner,
          accountLivenessExpiresAt: _accountLivenessExpiresAt,
          hasAccountConnectRoute: _hasAccountConnectRoute,
          hasVerifiedAccountRoute: _hasVerifiedAccountRoute,
          mainComputerAsleep: _mainComputerAsleep,
          mainComputerSignedOut: _mainComputerSignedOut,
          key: _key,
          source: _source,
          ...summary
        }) => summary,
      ),
      revision: projection.revision,
      schemaVersion: 1,
      selectedDeploymentId: projection.selectedDeploymentId,
    });
  }

  async select(input: unknown): Promise<DesktopDeploymentSelection> {
    const parsed = DesktopSelectDeploymentInputSchema.parse(input);
    await this.#catalog.select(parsed.deploymentId);
    return this.selection();
  }

  async setRoute(input: unknown): Promise<DesktopDeploymentSelection> {
    const parsed = DesktopSetDeploymentRouteInputSchema.parse(input);
    await this.#catalog.setPreferredEndpoint(parsed);
    return this.selection();
  }

  /**
   * One request from the bundled UI, pinned to the Deployment it names, answered
   * with the Host's own status, content headers and bytes as they stream. The
   * body is read here first so a session that lapsed can be recovered and the
   * request replayed. A transport failure is named in a header.
   */
  forward(
    deploymentId: DeploymentId,
    path: string,
    request: Request,
    options: {
      /**
       * Main's own call to that Home, answered under that Home's own session
       * whether or not it is the selected one, as summary reads are.
       */
      readonly anyHome?: boolean;
    } = {},
  ): Promise<Response> {
    const requestId = DesktopHostRequestIdSchema.safeParse(
      request.headers.get(desktopHostRequestIdHeader),
    );
    const refused =
      !requestId.success || this.#forwarded.has(requestId.data) || this.#disposed
        ? 400
        : !forwardedMethods.includes(request.method)
          ? 405
          : null;
    if (refused !== null || !requestId.success) {
      void request.body?.cancel().catch(() => undefined);
      return Promise.resolve(new Response(null, { status: refused ?? 400 }));
    }
    const id = requestId.data;
    const controller = new AbortController();
    this.#forwarded.set(id, controller);
    if (this.#cancelledEarly.delete(id)) controller.abort(new HostTransportError("cancelled"));
    // A caller in main, such as the menu bar's bounded reads, cancels through its own signal.
    const cancelled = () => controller.abort(new HostTransportError("cancelled"));
    if (request.signal.aborted) cancelled();
    else request.signal.addEventListener("abort", cancelled, { once: true });
    // Taken before anything awaits: a sign-in again during the lookups below is another
    // session, and a personal selection that moves away and back is another attachment. A
    // request for a Deployment main hadn't yet resolved as selected is held from resolution.
    const epoch = this.#sessionEpoch(deploymentId);
    const selection =
      this.#selectedDeploymentId === deploymentId ? this.retainSelection() : () => undefined;
    const sameSession = () => {
      if (this.#sessionEpoch(deploymentId) !== epoch)
        throw new HostTransportError("deployment-changed");
    };
    let settled: Promise<void> = Promise.resolve();
    return this.#forward(
      id,
      deploymentId,
      path,
      request,
      controller.signal,
      sameSession,
      selection,
      (exchange) => {
        settled = exchange;
        this.#inflightSettled.set(id, exchange);
      },
      options.anyHome === true,
    )
      .catch((error: unknown) => this.#refused(path, error))
      .finally(
        () =>
          void settled.finally(() => {
            request.signal.removeEventListener("abort", cancelled);
            this.#forwarded.delete(id);
            if (this.#inflightSettled.get(id) === settled) this.#inflightSettled.delete(id);
          }),
      );
  }

  /** Consumes main's recorded transport failure for a response whose body aborted mid-stream. */
  async takeStreamError(requestId: string): Promise<DesktopHostTransportErrorCode | null> {
    const parsed = DesktopHostRequestIdSchema.safeParse(requestId);
    if (!parsed.success) return null;
    const id = parsed.data;
    const existing = this.#streamErrors.get(id);
    if (existing) {
      this.#streamErrors.delete(id);
      return existing;
    }
    const inflight = this.#inflightSettled.get(id);
    if (inflight) {
      await Promise.race([
        inflight,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250);
          timer.unref?.();
        }),
      ]);
    }
    const recorded = this.#streamErrors.get(id) ?? null;
    if (recorded) this.#streamErrors.delete(id);
    return recorded;
  }

  /**
   * Main's own refusal of a window request, recorded by route and code so the
   * log says why a window couldn't open. The window's own cancel is not one.
   */
  #logRefusal(path: string, error: unknown): void {
    const failure = classifyClientFailure(error);
    if (failure.kind !== "cancelled" || failure.reason === "deployment-changed") {
      try {
        this.#log?.("desktop.host-route.refused", {
          route: hostRouteLabel(path),
          code: failure.code,
        });
      } catch {
        /* Diagnostics cannot change the answer. */
      }
    }
  }

  #refused(path: string, error: unknown): Response {
    this.#logRefusal(path, error);
    return transportFailure(error);
  }

  #recordStreamError(id: string, path: string, error: unknown, fromAppOrigin: boolean): void {
    this.#logRefusal(path, error);
    if (!fromAppOrigin) return;
    const code =
      error instanceof HostTransportError
        ? DesktopHostTransportErrorCodeSchema.safeParse(error.code)
        : error instanceof HostRouteUnavailableError
          ? { success: true as const, data: "unreachable" as const }
          : { success: false as const };
    if (!code.success || code.data === "cancelled") return;
    this.#streamErrors.set(id, code.data);
    if (this.#streamErrors.size > 256)
      this.#streamErrors.delete(this.#streamErrors.keys().next().value!);
  }

  async #forward(
    requestId: string,
    deploymentId: DeploymentId,
    path: string,
    request: Request,
    signal: AbortSignal,
    sameSession: () => void,
    sameSelection: () => void,
    relaying: (settled: Promise<void>) => void,
    anyHome = false,
  ): Promise<Response> {
    const pathname = path.split("?", 1)[0]!;
    const headers: Partial<Record<ForwardedHeader, string>> = {};
    for (const [name, field] of Object.entries(forwardedRequestHeaders)) {
      const value = request.headers.get(name);
      if (value !== null) headers[field] = value;
    }
    const expectedSession = request.headers.get(expectedMutationSessionHeader);
    const presence = request.headers.get(presenceHeader);
    const summary = anyHome || (request.method === "POST" && pathname === "/v1/rpc/attention.get");
    // Every wait before the exchange ends with the caller's signal, too.
    const transport = await untilAborted(this.#transport(deploymentId, summary), signal);
    // Only the selection's own requests answer to it; chooser reads don't.
    const arrived =
      transport === this
        ? () => {
            sameSession();
            sameSelection();
          }
        : sameSession;
    arrived();
    let body: Uint8Array<ArrayBuffer> | undefined;
    let attachment: SelectedAttachment | undefined;
    let admitted = arrived;
    if (request.body) {
      // The body can take a while; the Account, route and attachment it was sent under are
      // fixed first, and every send of it, a replay included, is checked against them.
      attachment = await untilAborted(transport.current(), signal);
      if (attachment.resolved.deploymentId !== deploymentId)
        throw new HostTransportError("deployment-changed");
      const retained = transport.retainAuthorization(attachment);
      admitted = () => {
        arrived();
        retained();
      };
      admitted();
      const read = await readRequestBody(request, requestByteLimit(pathname), signal);
      if (!read) return hostRefusal(413, "bad_request", "Request body is too large", false);
      body = read;
      admitted();
    }
    // An upload's bytes go out before its answer: it waits longer for headers, but never
    // without bound.
    const timeoutMs = isDesktopHostUploadPath(pathname)
      ? fileTransferHeadersTimeoutMs
      : body
        ? bufferedHostResponseTimeoutMs(body.byteLength)
        : undefined;
    const initiator = "initiatorOrigin" in request ? request.initiatorOrigin : undefined;
    const forwarded = {
      expectedDeploymentId: deploymentId,
      ...(attachment ? { expectedAttachmentKey: attachment.resolved.key } : {}),
      admitted,
      headers: {
        ...headers,
        additional:
          pathname === "/v1/rpc/commands.dispatch"
            ? {
                ...(expectedSession ? { [expectedMutationSessionHeader]: expectedSession } : {}),
                ...(presence ? { [presenceHeader]: presence } : {}),
              }
            : pathname === "/v1/rpc/browser.hosted.open" && isDesktopUiOrigin(initiator)
              ? { [desktopBrowserParentHeader]: initiator }
              : {},
      },
      method: request.method,
      path,
      signal,
      ...(body ? { body } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    };
    const command = pathname === "/v1/rpc/commands.dispatch" && body ? observedCommand(body) : null;
    // Enrolling this computer is desktop-local setup main completes, whichever of the
    // window's UIs asked: the route admitted only Opensteer's own UI or the Home's own.
    // A move of Opensteer may be a move to this computer, which main then carries out.
    if (command) return this.#forwardObserved(transport, command, forwarded);
    const fromAppOrigin = isDesktopUiOrigin(initiator);
    const relayed = relay(
      transport,
      forwarded,
      (error) => this.#refused(path, error),
      (error) => this.#recordStreamError(requestId, path, error, fromAppOrigin),
    );
    relaying(relayed.settled);
    return relayed.response;
  }

  /** Ends every request still being forwarded: the page that made them has gone. */
  cancelForwardedRequests(): void {
    this.#cancelledEarly.clear();
    for (const controller of this.#forwarded.values())
      controller.abort(new HostTransportError("cancelled"));
  }

  /** A renderer's abort: Electron gives the protocol handler a Request without its signal. */
  cancelRequest(input: unknown): void {
    const { requestId } = DesktopCancelHostRequestInputSchema.parse(input);
    const controller = this.#forwarded.get(requestId);
    if (controller) {
      controller.abort(new HostTransportError("cancelled"));
      return;
    }
    this.#cancelledEarly.add(requestId);
    if (this.#cancelledEarly.size > maximumEarlyCancellations)
      this.#cancelledEarly.delete(this.#cancelledEarly.values().next().value!);
  }

  /**
   * Main owns this Mac's device key, so it prepares enrollment before the Host
   * issues a token and records the issued token before the renderer sees it.
   */
  async #forwardObserved(
    transport: HostTransport,
    command: HostApiCommandInput,
    request: Parameters<HostTransport["exchange"]>[0] & {
      readonly expectedDeploymentId: DeploymentId;
    },
  ): Promise<Response> {
    const deploymentId = request.expectedDeploymentId;
    const exchange = async () => {
      const response = await transport.exchange(request, async (response, progress) => ({
        bytes: await readBoundedResponse(response, {
          ...progress,
          maximumBytes: maximumCommandResponseBytes,
          sizeError: () => new HostTransportError("response-too-large"),
        }),
        headers: responseHeaders(response.headers),
        status: response.status,
      }));
      if (response.status === 200 && this.#observeCommand) {
        const envelope = z
          .object({ ok: z.literal(true), data: hostApi["commands.dispatch"].success })
          .safeParse(parseJson(response.bytes));
        if (envelope.success) await this.#observeCommand(deploymentId, command, envelope.data.data);
      }
      return new Response(response.bytes, {
        status: response.status,
        headers: response.headers,
      });
    };
    return this.#withPreparedEnrollment && command.type === "runner.enrollment.createLocal"
      ? this.#withPreparedEnrollment(deploymentId, command, exchange)
      : exchange();
  }

  /** Main-process app traffic keeps the attachment fence until its streamed body ends. */
  mediaTransport(deploymentId: DeploymentId): Promise<HostTransport> {
    return this.#transport(deploymentId, true);
  }

  streamApp(input: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: ReadableStream<Uint8Array>;
    readonly signal?: AbortSignal;
  }): Promise<Response> {
    let resolve!: (response: Response) => void;
    let reject!: (error: unknown) => void;
    const ready = new Promise<Response>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    void this.exchange(
      { ...input, credentials: "omit", redirect: "manual", headers: { additional: input.headers } },
      async (response, progress) => {
        if (!response.body) {
          resolve(response);
          return;
        }
        const { body, done } = streamBoundedResponse(response, {
          ...progress,
          maximumBytes: Number.MAX_SAFE_INTEGER,
        });
        resolve(
          new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        );
        await done;
      },
      "app-stream",
    ).catch(reject);
    return ready;
  }

  async openWebSocket(
    ownerId: number,
    input: unknown,
    onEvent: (event: DesktopHostWebSocketEvent) => void,
    options?: { readonly allowBackground?: boolean },
  ): Promise<{ readonly connectionId: string }> {
    const parsed = DesktopOpenHostWebSocketInputSchema.parse(input);
    if (!Number.isSafeInteger(ownerId) || ownerId < 0) throw new Error("Invalid socket owner.");
    const connectionId = `desktop_host_socket_${globalThis.crypto.randomUUID()}`;
    // The IPC connection id authorizes renderer commands; diagnostics get an
    // independent id which cannot be used to send or close a socket.
    const socketId = `host_socket_${globalThis.crypto.randomUUID()}`;
    const ownerGeneration = this.#ownerGenerations.get(ownerId) ?? 0;
    const transport = await this.#transport(
      parsed.expectedDeploymentId,
      options?.allowBackground === true,
    );
    const selected = await transport.current();
    if (
      parsed.expectedDeploymentId !== undefined &&
      selected.resolved.deploymentId !== parsed.expectedDeploymentId
    )
      throw new HostTransportError("deployment-changed");
    const generation = this.#socketGenerations.get(transport) ?? 0;
    const browser = browserSocketPath(parsed.path);
    const diagnostic = hostSocketDiagnostic(parsed.path);
    const diagnose = (event: string, fields: Record<string, string | number | boolean> = {}) => {
      try {
        this.#log?.(event, { socketId, ...diagnostic, ...fields });
      } catch {
        // A logger cannot change socket ownership or delivery.
      }
    };
    let presentedSurface: string | null = null;
    let pendingSubscription: {
      readonly surfaceId: string;
      readonly revision: number;
      readonly selected: boolean;
    } | null = null;
    let consumerToken: string | null = null;
    let viewerToken: string | null = null;
    const diagnoseTarget = (data: string | Uint8Array) => {
      if (diagnostic.kind !== "browser" || typeof data !== "string") return;
      // Fast prefilter for our own JSON.stringify'd stream.subscribe / stream.unsubscribe messages.
      if (!data.includes('"stream.')) return;
      try {
        const message = BrowserClientMessageSchema.safeParse(JSON.parse(data));
        if (
          browser &&
          admitted &&
          message.success &&
          (message.data.type === "stream.subscribe" || message.data.type === "stream.unsubscribe")
        ) {
          if (
            message.data.type === "stream.subscribe" &&
            message.data.surfaceId &&
            message.data.subscriptionRevision !== undefined
          ) {
            const selected = message.data.selected === true;
            pendingSubscription = {
              surfaceId: message.data.surfaceId,
              revision: message.data.subscriptionRevision,
              selected,
            };
            presentedSurface = null;
            for (const listener of this.#browserControlListeners)
              listener({
                connectionId,
                ownerId,
                ...browser,
                type: "presentation",
                surfaceId: null,
                selected,
              });
          } else {
            pendingSubscription = null;
            presentedSurface =
              message.data.type === "stream.subscribe" ? (message.data.surfaceId ?? null) : null;
            for (const listener of this.#browserControlListeners)
              listener({
                connectionId,
                ownerId,
                ...browser,
                type: "presentation",
                surfaceId: presentedSurface,
              });
          }
        }
        if (
          message.success &&
          message.data.type === "stream.subscribe" &&
          message.data.surfaceId &&
          diagnostic.surfaceCorrelationId !==
            this.#surfaceCorrelationId(diagnostic.sessionId, message.data.surfaceId)
        ) {
          diagnostic.surfaceCorrelationId = this.#surfaceCorrelationId(
            diagnostic.sessionId,
            message.data.surfaceId,
          );
          diagnose("desktop.host-socket.target");
        }
      } catch {
        // Only a validated target selection contributes diagnostic metadata.
      }
    };
    const startedAt = performance.now();
    let closed = false;
    let admitted = false;
    let realtimeOpened = false;
    const observeRealtime = (type: "opened" | "closed") => {
      if (diagnostic.kind !== "realtime") return;
      for (const listener of this.#realtimeSocketListeners) {
        try {
          listener({
            type,
            connectionId,
            ownerId,
            deploymentId: selected.resolved.deploymentId,
          });
        } catch {
          // An observer cannot retain or fail a socket.
        }
      }
    };
    const observe = (type: DesktopBrowserSocketObservation["type"], code?: number) => {
      if (!browser) return;
      const event: DesktopBrowserSocketObservation = {
        connectionId,
        ownerId,
        ...browser,
        type,
        ...(code === undefined ? {} : { code }),
      };
      for (const listener of this.#browserControlListeners) {
        try {
          listener(event);
        } catch {
          /* Observers cannot retain a socket. */
        }
      }
      for (const listener of this.#browserSocketListeners) {
        try {
          listener(event);
        } catch {
          // An observer cannot keep a renderer's socket alive.
        }
      }
    };
    const release = (code?: number) => {
      if (closed) return;
      closed = true;
      this.#sockets.delete(connectionId);
      observe("closed", code);
      if (realtimeOpened) {
        realtimeOpened = false;
        observeRealtime("closed");
      }
    };
    const deliver = (event: OutboundSocketEvent): boolean => {
      if (closed && event.type !== "close") return true;
      const output = DesktopHostWebSocketEventSchema.safeParse({ connectionId, ...event });
      if (!output.success) return false;
      try {
        onEvent(output.data);
        return true;
      } catch {
        return false;
      }
    };
    // Every way a connection ends comes through here, whichever side ends it,
    // so the renderer hears exactly one close: one never told keeps a socket it
    // believes open, and nothing it does will replace it.
    const end = (code: number, reason: string, initiator: SocketEndInitiator): void => {
      if (closed) return;
      const closeCode = Number.isInteger(code) && code >= 0 && code <= 4_999 ? code : 1_006;
      const closeReason = boundedMessage(reason);
      release(closeCode);
      deliver({ code: closeCode, reason: closeReason, type: "close" });
      diagnose("desktop.host-socket.closed", {
        code: closeCode,
        reason: socketDiagnosticReasons.has(closeReason) ? closeReason : "other",
        initiator,
        lifetimeMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    };
    const network = await transport
      .openSocket({ path: parsed.path }, (socket) => {
        if (transport.currentKey() !== selected.resolved.key || this.#disposed)
          throw new HostTransportError("deployment-changed");
        if (
          generation !== (this.#socketGenerations.get(transport) ?? 0) ||
          ownerGeneration !== (this.#ownerGenerations.get(ownerId) ?? 0)
        ) {
          end(4_001, "Deployment changed", "deployment-changed");
          socket.close(4_001, "Deployment changed");
        }
        const invalidate = (code: number, reason: string, ownerMessage: string): void => {
          if (closed) return;
          deliver({ message: ownerMessage, type: "error" });
          end(code, reason, "undeliverable");
          socket.close(code, reason);
        };
        return {
          close: (code, reason) => end(code, reason, "network"),
          error: (message) => {
            if (closed) return;
            if (
              !deliver({ message: boundedMessage(message) || "Host socket failed.", type: "error" })
            )
              invalidate(
                consumerUnavailableCloseCode,
                "Client unavailable",
                "The client could not receive this frame.",
              );
          },
          message: (data) => {
            if (closed) return;
            if (browser && !admitted && typeof data === "string") {
              let message: unknown;
              try {
                message = JSON.parse(data);
              } catch {
                message = null;
              }
              const snapshot = BrowserServerMessageSchema.safeParse(message);
              if (
                snapshot.success &&
                snapshot.data.type === "browser.snapshot" &&
                snapshot.data.sessionId === browser.sessionId
              ) {
                consumerToken =
                  snapshot.data.passkeys === "native" || snapshot.data.passkeys === "notice"
                    ? (snapshot.data.passkeyConsumerToken ?? null)
                    : null;
                viewerToken = snapshot.data.consumerToken ?? null;
                admitted = true;
                observe("admitted");
              }
            }
            let rendererData = data;
            if (browser && admitted && typeof data === "string") {
              let raw: unknown = null;
              try {
                raw = JSON.parse(data);
                const message = BrowserServerMessageSchema.parse(raw);
                if (
                  message.type === "browser.surface" &&
                  pendingSubscription !== null &&
                  message.surfaceId === pendingSubscription.surfaceId &&
                  message.subscriptionRevision === pendingSubscription.revision
                ) {
                  const selected = pendingSubscription.selected;
                  pendingSubscription = null;
                  presentedSurface = message.surface ? message.surfaceId : null;
                  for (const listener of this.#browserControlListeners)
                    listener({
                      connectionId,
                      ownerId,
                      ...browser,
                      type: "presentation",
                      surfaceId: presentedSurface,
                      selected,
                    });
                }
                for (const listener of this.#browserControlListeners)
                  listener({ connectionId, ownerId, ...browser, type: "message", message });
                // Main presents the request; the renderer learns only that its offer ended.
                if (message.type === "browser.passkey.request")
                  rendererData = JSON.stringify({
                    type: "browser.passkey.withdrawn",
                    requestId: message.requestId,
                  });
              } catch {
                /* The renderer's existing protocol boundary reports invalid frames. */
              }
              // A malformed request still never carries its ceremony details to the renderer.
              if (
                rendererData === data &&
                typeof raw === "object" &&
                raw !== null &&
                (raw as { type?: unknown }).type === "browser.passkey.request"
              )
                return;
            }
            if (
              diagnostic.kind === "realtime" &&
              typeof data === "string" &&
              this.#realtimeResourceListeners.size > 0 &&
              data.includes('"host.resource"')
            ) {
              try {
                // Both live pushes and reconnect `reply: true` frames carry non-empty `revisions`
                // whenever watched kinds moved (including while the socket was down); empty
                // replies are rejected by `PersonalResourceRevisionsSchema`.
                const parsed = RealtimeResourceFrameSchema.safeParse(JSON.parse(data));
                if (parsed.success) {
                  const kinds = Object.keys(parsed.data.revisions) as PersonalResourceKind[];
                  for (const listener of this.#realtimeResourceListeners) {
                    try {
                      listener({ deploymentId: selected.resolved.deploymentId, kinds });
                    } catch {
                      // An observer cannot retain or fail a socket.
                    }
                  }
                }
              } catch {
                // The renderer's existing protocol boundary reports invalid frames.
              }
            }
            if (
              !deliver(
                typeof rendererData === "string"
                  ? { data: rendererData, type: "text" }
                  : { data: new Uint8Array(rendererData), type: "binary" },
              )
            )
              invalidate(
                invalidHostFrameCloseCode,
                "Invalid Host frame",
                "The Host sent an invalid frame.",
              );
          },
          open: () => {
            if (!closed) {
              diagnose("desktop.host-socket.opened");
              if (diagnostic.kind === "realtime" && !realtimeOpened) {
                realtimeOpened = true;
                observeRealtime("opened");
              }
            }
            if (!closed && !deliver({ type: "open" }))
              invalidate(
                consumerUnavailableCloseCode,
                "Client unavailable",
                "The client could not receive this frame.",
              );
          },
        };
      })
      .catch((error: unknown) => {
        release();
        throw error;
      });
    if (
      !closed &&
      generation === (this.#socketGenerations.get(transport) ?? 0) &&
      ownerGeneration === (this.#ownerGenerations.get(ownerId) ?? 0)
    )
      this.#sockets.set(connectionId, {
        end,
        network,
        transport,
        ownerId,
        diagnoseTarget,
        passkeyConsumer: (surfaceId) =>
          admitted && presentedSurface === surfaceId ? consumerToken : null,
        viewerConsumer: (surfaceId) =>
          admitted && presentedSurface === surfaceId ? viewerToken : null,
      });
    else if (!closed) {
      end(4_001, "Deployment changed", "deployment-changed");
      network.close(4_001, "Deployment changed");
    }
    return DesktopOpenHostWebSocketResultSchema.parse({ connectionId });
  }

  sendWebSocket(ownerId: number, input: unknown): void {
    const command = DesktopHostWebSocketCommandSchema.parse(input);
    const socket = this.#ownedSocket(ownerId, command.connectionId);
    if (typeof command.data === "string") {
      let value: unknown;
      try {
        value = JSON.parse(command.data);
      } catch {
        value = null;
      }
      const message = BrowserClientMessageSchema.safeParse(value);
      if (message.success && message.data.type.startsWith("passkey."))
        throw new Error("Passkeys are answered by desktop main.");
    }
    socket.diagnoseTarget(command.data);
    socket.network.send(command.data);
  }

  closeWebSocket(ownerId: number, input: unknown): void {
    const parsed = DesktopCloseHostWebSocketInputSchema.parse(input);
    const socket = this.#ownedSocket(ownerId, parsed.connectionId);
    socket.end(parsed.code ?? 1_005, parsed.reason ?? "", "renderer");
    socket.network.close(parsed.code, parsed.reason);
  }

  /**
   * Opens `/v1/media` directly from Desktop Main and bridges raw binary frames
   * straight onto `port` (transferred to the Renderer's Viewer Web Worker)
   * with zero JSON/Zod parsing and zero per-frame IPC copies.
   */
  async openMediaPort(
    ownerId: number,
    options: { readonly expectedDeploymentId?: DeploymentId },
    port: {
      on(event: "message", listener: (event: { readonly data: unknown }) => void): void;
      on(event: "close", listener: () => void): void;
      postMessage(message: unknown): void;
      start(): void;
      close(): void;
    },
  ): Promise<void> {
    if (this.#disposed) throw new HostTransportError("cancelled");
    const ownerGeneration = this.#ownerGenerations.get(ownerId) ?? 0;
    const transport = await this.#transport(options.expectedDeploymentId, false);
    const selected = await transport.current();
    if (
      options.expectedDeploymentId !== undefined &&
      selected.resolved.deploymentId !== options.expectedDeploymentId
    ) {
      throw new HostTransportError("deployment-changed");
    }
    const generation = this.#socketGenerations.get(transport) ?? 0;
    const connectionId = `media_${randomBytes(12).toString("hex")}`;
    let closed = false;
    let wsOpened = false;
    const pendingOutbound: Uint8Array[] = [];

    const end = (code: number, reason: string, _initiator: SocketEndInitiator): void => {
      if (closed) return;
      closed = true;
      pendingOutbound.length = 0;
      this.#sockets.delete(connectionId);
      try {
        port.postMessage({ type: "close", code, reason: boundedMessage(reason) });
        port.close();
      } catch {
        // Port already closed.
      }
    };

    const network = await transport.openSocket({ path: "/v1/media" }, (socket) => {
      if (
        transport.currentKey() !== selected.resolved.key ||
        this.#disposed ||
        generation !== (this.#socketGenerations.get(transport) ?? 0) ||
        ownerGeneration !== (this.#ownerGenerations.get(ownerId) ?? 0)
      ) {
        end(4_001, "Deployment changed", "deployment-changed");
        socket.close(4_001, "Deployment changed");
      }
      return {
        open: () => {
          if (closed) return;
          wsOpened = true;
          for (const queued of pendingOutbound.splice(0)) {
            socket.send(queued);
          }
        },
        message: (data) => {
          if (closed || typeof data === "string") return;
          try {
            // Copy WS buffer views into an exact-size Uint8Array only when backed by a larger
            // pooled slab so Electron structured cloning never duplicates an unused slab across
            // MessagePort, while exact-sized Chromium net.WebSocket buffers pass without copying.
            const exact =
              data instanceof Uint8Array
                ? data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
                  ? data
                  : (() => {
                      const out = new Uint8Array(data.byteLength);
                      out.set(data);
                      return out;
                    })()
                : data;
            port.postMessage(exact);
          } catch {
            end(1_006, "Media port closed", "undeliverable");
            socket.close(1_006, "Media port closed");
          }
        },
        error: (message) => end(1_006, message, "network"),
        close: (code, reason) => end(code, reason, "network"),
      };
    });

    if (
      closed ||
      generation !== (this.#socketGenerations.get(transport) ?? 0) ||
      ownerGeneration !== (this.#ownerGenerations.get(ownerId) ?? 0)
    ) {
      end(4_001, "Deployment changed", "deployment-changed");
      network.close(4_001, "Deployment changed");
      return;
    }

    this.#sockets.set(connectionId, {
      end,
      network,
      transport,
      ownerId,
      diagnoseTarget: () => undefined,
      passkeyConsumer: () => null,
      viewerConsumer: () => null,
    });

    port.on("message", (event) => {
      if (closed) return;
      const data = event.data;
      if (data instanceof Uint8Array) {
        if (wsOpened) {
          network.send(data);
        } else if (pendingOutbound.length < 128) {
          pendingOutbound.push(data);
        }
      } else if (data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(data);
        if (wsOpened) {
          network.send(bytes);
        } else if (pendingOutbound.length < 128) {
          pendingOutbound.push(bytes);
        }
      } else if (
        data &&
        typeof data === "object" &&
        (data as { type?: unknown }).type === "close"
      ) {
        const msg = data as { code?: number; reason?: string };
        end(msg.code ?? 1_000, msg.reason ?? "Client closed", "renderer");
        network.close(msg.code ?? 1_000, msg.reason ?? "Client closed");
      }
    });
    port.on("close", () => {
      if (closed) return;
      end(1_000, "Client closed", "renderer");
      network.close(1_000, "Client closed");
    });
    port.start();
  }

  closeSocketsForOwner(ownerId: number): void {
    this.#ownerGenerations.set(ownerId, (this.#ownerGenerations.get(ownerId) ?? 0) + 1);
    for (const socket of this.#sockets.values()) {
      if (socket.ownerId !== ownerId) continue;
      socket.end(1_000, "Client closed", "owner-gone");
      socket.network.close(1_000, "Client closed");
    }
  }

  override closeAllSockets(): void {
    this.#closeTransportSockets(this);
    super.closeAllSockets();
  }

  #closeTransportSockets(transport: HostTransport): void {
    this.#socketGenerations.set(transport, (this.#socketGenerations.get(transport) ?? 0) + 1);
    for (const socket of this.#sockets.values()) {
      if (socket.transport === transport)
        socket.end(4_001, "Deployment changed", "deployment-changed");
    }
  }

  override async current(): Promise<import("@opensteer/client/auth").SelectedAttachment> {
    const selected = await super.current();
    this.#selectedDeploymentId = selected.resolved.deploymentId;
    return selected;
  }

  closeDeploymentConnections(deploymentId: DeploymentId): void {
    this.#sessionEpochs.set(deploymentId, this.#sessionEpoch(deploymentId) + 1);
    // The selected transport caches its identity; do not resolve a different route during fencing.
    if (this.#selectedDeploymentId === deploymentId) this.invalidateSession();
    const summary = this.#summaries.get(deploymentId);
    if (summary) {
      this.#closeTransportSockets(summary);
      summary.invalidateSession();
    }
  }

  #sessionEpoch(deploymentId: DeploymentId): number {
    return this.#sessionEpochs.get(deploymentId) ?? 0;
  }

  closeAllConnections(): void {
    this.closeAllSockets();
    for (const summary of this.#summaries.values()) summary.closeAllSockets();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.cancelForwardedRequests();
    this.#unsubscribeCatalog();
    this.closeAllConnections();
    this.#summaries.clear();
    this.#streamErrors.clear();
  }

  async #transport(deploymentId?: DeploymentId, summary = false): Promise<HostTransport> {
    if (this.#disposed) throw new HostTransportError("cancelled");
    if (deploymentId === undefined) return this;
    const catalog = await this.#catalog.load();
    if (this.#disposed) throw new HostTransportError("cancelled");
    const connection = catalog.deployments.find(
      ({ authority }) => authority.document.deploymentId === deploymentId,
    );
    if (!connection) throw new HostTransportError("deployment-changed");
    if (!summary || catalog.selectedDeploymentId === deploymentId) return this;
    let transport = this.#summaries.get(deploymentId);
    if (!transport) {
      transport = new HostTransport({ ...this.#summaryOptions, deploymentId });
      this.#summaries.set(deploymentId, transport);
    }
    return transport;
  }

  observeBrowserSockets(listener: (event: DesktopBrowserSocketObservation) => void): () => void {
    this.#browserSocketListeners.add(listener);
    return () => {
      this.#browserSocketListeners.delete(listener);
    };
  }

  observeRealtimeSockets(
    listener: (event: {
      readonly type: "opened" | "closed";
      readonly connectionId: string;
      readonly ownerId: number;
      readonly deploymentId: DeploymentId;
    }) => void,
  ): () => void {
    this.#realtimeSocketListeners.add(listener);
    return () => {
      this.#realtimeSocketListeners.delete(listener);
    };
  }

  /**
   * Observes non-empty `host.resource` revisions delivered on `/v1/realtime`
   * sockets (for resource kinds watched by the renderer's realtime stream).
   */
  observeRealtimeResources(
    listener: (event: {
      readonly deploymentId: DeploymentId;
      readonly kinds: readonly PersonalResourceKind[];
    }) => void,
  ): () => void {
    this.#realtimeResourceListeners.add(listener);
    return () => {
      this.#realtimeResourceListeners.delete(listener);
    };
  }

  passkeyConsumerToken(ownerId: number, connectionId: string, surfaceId: string): string | null {
    const socket = this.#sockets.get(connectionId);
    return socket?.ownerId === ownerId ? socket.passkeyConsumer(surfaceId) : null;
  }

  viewerConsumerToken(ownerId: number, connectionId: string, surfaceId: string): string | null {
    const socket = this.#sockets.get(connectionId);
    return socket?.ownerId === ownerId ? socket.viewerConsumer(surfaceId) : null;
  }
  observeBrowserControl(listener: (event: DesktopBrowserControlObservation) => void): () => void {
    this.#browserControlListeners.add(listener);
    return () => {
      this.#browserControlListeners.delete(listener);
    };
  }
  sendBrowserControl(ownerId: number, connectionId: string, message: BrowserClientMessage): void {
    this.#ownedSocket(ownerId, connectionId).network.send(
      JSON.stringify(BrowserClientMessageSchema.parse(message)),
    );
  }

  #ownedSocket(ownerId: number, connectionId: string): OwnedSocket {
    const socket = this.#sockets.get(connectionId);
    if (!socket || socket.ownerId !== ownerId) {
      throw new Error("This Host WebSocket belongs to another owner.");
    }
    return socket;
  }

  #surfaceCorrelationId(sessionId: string | undefined, surfaceId: string): string {
    // Surface ids are arbitrary strings. A per-transport key keeps even a URL
    // or credential out of logs and prevents guessing values from the digest.
    return `surface_${createHmac("sha256", this.#surfaceDiagnosticKey)
      .update(JSON.stringify([sessionId, surfaceId]))
      .digest("hex")}`;
  }
}

const socketDiagnosticReasons = new Set([
  "",
  "Client closed",
  "Deployment changed",
  "Host stopped",
  "Invalid frame",
  "Invalid Host protocol frame",
  "Invalid browser protocol frame",
  "Invalid Host frame",
  "Invalid realtime publication",
  "Client unavailable",
  "Target released",
  "Display viewer closed",
  "session-ended",
  "Phone disconnected",
  "Display stream ended",
  "Host is shutting down",
  "Liveness probe unanswered",
  "Liveness probe unsendable",
  "Realtime channel silent",
  "Realtime transport interrupted",
  "Subscription unsendable",
  "Fresh snapshot required",
  "Unsupported Opensteer protocol version",
  "slow consumer",
]);

function hostSocketDiagnostic(path: string): Record<string, string> {
  const { pathname, searchParams } = new URL(path, "https://host.invalid");
  if (pathname === "/v1/realtime") return { kind: "realtime" };
  if (pathname === "/v1/media") return { kind: "media" };
  const browser = /^\/v1\/browser-sessions\/([^/]+)\/connect$/.exec(pathname);
  if (browser) {
    const session = BrowserSessionIdSchema.safeParse(browser[1]);
    const mode = searchParams.get("mode") ?? "control";
    return {
      kind: "browser",
      mode: mode === "watch" || mode === "control" ? mode : "unknown",
      ...(session.success ? { sessionId: session.data } : {}),
    };
  }
  if (
    /^\/v1\/computer-use\/sessions\/[^/]+\/display$/.test(pathname) ||
    /^\/v1\/computer-use\/views\/[^/]+\/[^/]+\/display$/.test(pathname)
  )
    return { kind: "display" };
  return { kind: "other" };
}

function browserSocketPath(path: string): { sessionId: BrowserSessionId; mode: "control" } | null {
  const url = new URL(path, "https://host.invalid");
  const match = /^\/v1\/browser-sessions\/([^/]+)\/connect$/.exec(url.pathname);
  if (!match) return null;
  let sessionId: unknown;
  try {
    sessionId = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  const parsed = BrowserSessionIdSchema.safeParse(sessionId);
  const mode = url.searchParams.get("mode") ?? "control";
  return parsed.success && mode === "control" ? { sessionId: parsed.data, mode } : null;
}

function boundedMessage(value: string): string {
  const sanitized = value.replace(/[\r\n]/gu, " ");
  let result = "";
  let bytes = 0;
  for (const character of sanitized) {
    const characterBytes = new TextEncoder().encode(character).byteLength;
    if (bytes + characterBytes > 1_000) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

type ForwardedHeader = (typeof forwardedRequestHeaders)[keyof typeof forwardedRequestHeaders];

/** Streams one Host response through, keeping the exchange's fence and deadlines until it ends. */
function relay(
  transport: HostTransport,
  request: Parameters<HostTransport["exchange"]>[0],
  refused: (error: unknown) => Response,
  streamFailed: (error: unknown) => void,
): { readonly response: Promise<Response>; readonly settled: Promise<void> } {
  const ready = Promise.withResolvers<Response>();
  let headersSent = false;
  let bodyEnded = false;
  const settled = transport
    .exchange(request, async (response, progress) => {
      const init = { status: response.status, headers: responseHeaders(response.headers) };
      if (!response.body || [204, 205, 304].includes(response.status)) {
        headersSent = true;
        bodyEnded = true;
        ready.resolve(new Response(null, init));
        return;
      }
      const { body, done } = streamBoundedResponse(response, {
        ...progress,
        maximumBytes: Number.MAX_SAFE_INTEGER,
      });
      headersSent = true;
      ready.resolve(new Response(body, init));
      await done;
      bodyEnded = true;
    })
    .catch((error: unknown) => {
      if (headersSent) {
        if (!bodyEnded) streamFailed(error);
      } else ready.resolve(refused(error));
    });
  return { response: ready.promise, settled };
}

/** A fixed name for a Host route, never text taken from the path itself. */
function hostRouteLabel(path: string): string {
  const pathname = path.split("?", 1)[0]!;
  const rpc = /^\/v1\/rpc\/([^/]+)$/u.exec(pathname)?.[1];
  if (rpc !== undefined && Object.hasOwn(hostApi, rpc)) return rpc;
  if (isDesktopHostUploadPath(pathname)) return "upload";
  return "other";
}

class RequestBodyTooLargeError extends Error {}

/**
 * The body read once, under its route's limit, as the one copy a 401 replay
 * sends again: Electron hands a Blob's bytes over as a single chunk, kept as it
 * is. The body is already on this computer, so a stall means it never will be.
 */
async function readRequestBody(
  request: Request,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const length = request.headers.get("content-length");
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => stalled.abort(new HostTransportError("timed-out")),
      requestBodyStallTimeoutMs,
    );
  };
  wait();
  try {
    await forEachBoundedResponseChunk(
      new Response(request.body, length === null ? {} : { headers: { "content-length": length } }),
      {
        maximumBytes,
        onProgress: wait,
        signal: AbortSignal.any([signal, stalled.signal]),
        sizeError: () => new RequestBodyTooLargeError(),
      },
      (chunk) => {
        chunks.push(chunk as Uint8Array<ArrayBuffer>);
      },
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return null;
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function requestByteLimit(pathname: string): number {
  return isDesktopHostUploadPath(pathname) ? attachmentMaxBytes : maximumJsonRequestBytes;
}

/** Main's own refusal, in the envelope and status the Host gives the same refusal. */
function hostRefusal(status: number, code: string, message: string, retryable: boolean): Response {
  return Response.json({ ok: false, error: { code, message, retryable } }, { status });
}

function responseHeaders(source: Headers): Headers {
  // Host bytes are data to the bundled UI, never a document it would render.
  const headers = new Headers({
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
  });
  for (const name of forwardedResponseHeaders) {
    const value = source.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

function transportFailure(error: unknown): Response {
  if (error instanceof HostCapacityError)
    return hostRefusal(429, "resource_exhausted", error.message, true);
  const failure = classifyClientFailure(error);
  if (failure.code === "unauthorized")
    return Response.json(
      {
        ok: false,
        error: {
          code: failure.code,
          reason: failure.reason,
          message: "Sign in to continue.",
          retryable: false,
          provenance: failure.provenance,
        },
      },
      { status: 401 },
    );
  if (!(error instanceof HostTransportError || error instanceof HostRouteUnavailableError))
    return hostRefusal(500, "internal", "The desktop could not complete this request.", false);
  return new Response(null, {
    status: 502,
    headers: {
      [desktopHostTransportErrorHeader]:
        error instanceof HostTransportError ? error.code : "unreachable",
    },
  });
}

function observedCommand(body: Uint8Array): HostApiCommandInput | null {
  const command = hostApi["commands.dispatch"].payload.safeParse(parseJson(body));
  return command.success &&
    (command.data.type === "runner.enrollment.createLocal" ||
      command.data.type === "mainComputer.change.start")
    ? command.data
    : null;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** `work`, or the signal's reason as soon as it aborts; the work itself runs on. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const abort = () => {
      void work.catch(() => undefined);
      rejectPromise(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        rejectPromise(error);
      },
    );
  });
}
