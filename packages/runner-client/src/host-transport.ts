import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { connect as connectTls } from "node:tls";
import WebSocket from "ws";
import { validateRunnerTransport, type RunnerTransportPolicy } from "./transport.js";

export type HostTransportErrorKind = "unreachable" | "refused" | "gateway" | "replyLost";

export type HostTransportCauseCode =
  | "ECONNREFUSED"
  | "ENOTFOUND"
  | "EAI_AGAIN"
  | "EHOSTUNREACH"
  | "ENETUNREACH"
  | "ETIMEDOUT"
  | "UND_ERR_CONNECT_TIMEOUT"
  | "CERT_HAS_EXPIRED"
  | "DEPTH_ZERO_SELF_SIGNED_CERT"
  | "SELF_SIGNED_CERT_IN_CHAIN"
  | "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
  | "ERR_TLS_CERT_ALTNAME_INVALID"
  | "ECONNRESET"
  | "EPIPE"
  | "UND_ERR_SOCKET"
  | "UND_ERR_HEADERS_TIMEOUT"
  | "UND_ERR_BODY_TIMEOUT"
  | "ERR_STREAM_PREMATURE_CLOSE"
  | "UNKNOWN";

export interface HostFetchInit extends Omit<RequestInit, "redirect"> {
  readonly expect?: "ok" | "any" | undefined;
  readonly redirect?: "error" | "manual" | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface HostRequestInit {
  readonly method?: "GET" | "PUT" | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly upload?: AsyncIterable<Uint8Array> | undefined;
}

export interface HostWebSocketOptions {
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly maxPayload?: number | undefined;
  /** How long the Home may take to answer the upgrade: 15 seconds when not given. */
  readonly handshakeTimeout?: number | undefined;
  /** A connection to the Home that is open already, to go over instead of a new one. */
  readonly over?: Socket | undefined;
}

export interface HostTransport {
  readonly origin: URL;
  url(path: string): URL;
  fetch(path: string, init?: HostFetchInit): Promise<Response>;
  request(path: string, init?: HostRequestInit): Promise<IncomingMessage>;
  webSocket(path: string, options?: HostWebSocketOptions): WebSocket;
}

export interface HostTransportErrorOptions {
  readonly kind: HostTransportErrorKind;
  readonly method: string;
  readonly origin: string;
  readonly route: string;
  readonly status?: number | undefined;
  readonly code?: HostTransportCauseCode | undefined;
}

const unreachableCauseCodes: ReadonlySet<HostTransportCauseCode> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

const replyLostCauseCodes: ReadonlySet<HostTransportCauseCode> = new Set([
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const nullBodyStatuses: ReadonlySet<number> = new Set([204, 205, 304]);

const maxCauseWalkDepth = 6;
const maxCauseWalkNodes = 32;

const apiVersionHeaderKeys: ReadonlySet<string> = new Set(
  Object.keys(apiVersionHeaders()).map((key) => key.toLowerCase()),
);

/** Matches `@opensteer/client`'s `isGatewayFailure`: 502, 503, 504, and Connect's tunnel 530. */
function isGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || status === 530;
}

function formatHostTransportErrorMessage(options: HostTransportErrorOptions): string {
  switch (options.kind) {
    case "unreachable":
      return `Host ${options.origin} could not be reached for ${options.method} ${options.route} (${options.code ?? "UNKNOWN"}); nothing was sent.`;
    case "gateway":
      return `Host gateway at ${options.origin} failed for ${options.method} ${options.route} (HTTP ${options.status ?? 0}); the request may not have reached the Host.`;
    case "refused":
      return `Host ${options.origin} refused ${options.method} ${options.route} (HTTP ${options.status ?? 0}); the Host received and rejected the request.`;
    case "replyLost":
      return `Host ${options.origin} did not finish replying to ${options.method} ${options.route} (${options.code ?? "UNKNOWN"}); the request may have been sent.`;
  }
}

/**
 * Classified Runner->Host transport failure.
 *
 * Intentionally carries only validated route/origin, HTTP status, or an
 * allowlisted transport code: raw causes and cause messages are never copied
 * or attached so tokens, query parameters, and proxy errors cannot leak.
 */
export class HostTransportError extends Error {
  readonly kind: HostTransportErrorKind;
  readonly status?: number;
  readonly code?: HostTransportCauseCode;
  readonly method: string;
  readonly route: string;

  constructor(options: HostTransportErrorOptions) {
    super(formatHostTransportErrorMessage(options));
    this.name = "HostTransportError";
    this.kind = options.kind;
    this.method = options.method;
    this.route = options.route;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.code !== undefined) {
      this.code = options.code;
    }
  }
}

/**
 * Classifies a Runner->Host network failure without leaking raw causes.
 *
 * Once a socket has completed TCP/TLS connect (`socketConnected === true`),
 * request bytes may have been transmitted, so every failure — including bare
 * `ETIMEDOUT` — settles as `replyLost` (unknown stays unknown). Bare
 * `ETIMEDOUT` is classified as `unreachable` only when proven pre-connect
 * (`socketConnected === false`).
 */
export function classifyHostTransportNetworkFailure(
  error: unknown,
  options?: { readonly socketConnected?: boolean | undefined },
): {
  readonly kind: "unreachable" | "replyLost";
  readonly code: HostTransportCauseCode;
} {
  const socketConnected = options?.socketConnected;
  const seen = new Set<unknown>();
  const queue: { readonly value: unknown; readonly depth: number }[] = [{ value: error, depth: 0 }];
  while (queue.length > 0 && seen.size < maxCauseWalkNodes) {
    const current = queue.shift()!;
    if (!current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
    seen.add(current.value);
    const candidate = current.value as {
      readonly code?: unknown;
      readonly cause?: unknown;
      readonly errors?: unknown;
    };
    if (typeof candidate.code === "string") {
      if (candidate.code === "ETIMEDOUT") {
        return {
          kind: socketConnected === false ? "unreachable" : "replyLost",
          code: "ETIMEDOUT",
        };
      }
      if (unreachableCauseCodes.has(candidate.code as HostTransportCauseCode)) {
        return {
          kind: socketConnected === true ? "replyLost" : "unreachable",
          code: candidate.code as HostTransportCauseCode,
        };
      }
      if (replyLostCauseCodes.has(candidate.code as HostTransportCauseCode)) {
        return { kind: "replyLost", code: candidate.code as HostTransportCauseCode };
      }
    }
    if (current.depth >= maxCauseWalkDepth) continue;
    if (candidate.cause !== undefined) {
      queue.push({ value: candidate.cause, depth: current.depth + 1 });
    }
    if (Array.isArray(candidate.errors)) {
      for (const nested of candidate.errors) {
        queue.push({ value: nested, depth: current.depth + 1 });
      }
    }
  }
  return { kind: "replyLost", code: "UNKNOWN" };
}

function toNetworkTransportError(
  error: unknown,
  method: string,
  origin: string,
  route: string,
  options?: { readonly socketConnected?: boolean | undefined },
): HostTransportError {
  const { kind, code } = classifyHostTransportNetworkFailure(error, options);
  return new HostTransportError({ code, kind, method, origin, route });
}

function trackSocketConnected(req: ClientRequest, isHttps: boolean): () => boolean {
  let connected = false;
  req.once("socket", (socket) => {
    if (req.reusedSocket) {
      connected = true;
      return;
    }
    if (isHttps) {
      const tlsSocket = socket as { readonly encrypted?: boolean };
      if (tlsSocket.encrypted && !socket.connecting) {
        connected = true;
        return;
      }
      socket.once("secureConnect", () => {
        connected = true;
      });
      return;
    }
    if (!socket.connecting && socket.readyState === "open") {
      connected = true;
      return;
    }
    socket.once("connect", () => {
      connected = true;
    });
  });
  return () => connected;
}

function mergeFetchHeaders(callerHeaders: RequestInit["headers"]): Headers {
  const headers = new Headers(callerHeaders);
  headers.delete("origin");
  for (const [key, value] of Object.entries(apiVersionHeaders())) {
    headers.set(key, value);
  }
  return headers;
}

function headersToOutgoing(headers: Headers): Record<string, string> {
  const outgoing: Record<string, string> = {};
  headers.forEach((value, key) => {
    outgoing[key] = value;
  });
  return outgoing;
}

function incomingHeadersToWeb(rawHeaders: readonly string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i]!, rawHeaders[i + 1]!);
  }
  return headers;
}

function incomingToWebStream(
  incoming: IncomingMessage,
  signal?: AbortSignal | null,
): ReadableStream<Uint8Array> {
  let closed = false;
  let cleanup: () => void = () => undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const finishError = (error: unknown) => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.error(error);
      };
      const finishClose = () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      };
      const onData = (chunk: Buffer | Uint8Array | string) => {
        if (closed) return;
        const bytes =
          typeof chunk === "string"
            ? Buffer.from(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(bytes);
        if ((controller.desiredSize ?? 0) <= 0) {
          incoming.pause();
        }
      };
      const onEnd = () => {
        if (incoming.complete) {
          finishClose();
        } else {
          finishError(
            Object.assign(new Error("Premature close"), {
              code: "ERR_STREAM_PREMATURE_CLOSE",
            }),
          );
        }
      };
      const onError = (error: unknown) => {
        finishError(signal?.aborted ? signal.reason : error);
      };
      const onClose = () => {
        if (signal?.aborted) {
          finishError(signal.reason);
        } else if (incoming.complete) {
          finishClose();
        } else {
          finishError(
            Object.assign(new Error("Premature close"), {
              code: "ERR_STREAM_PREMATURE_CLOSE",
            }),
          );
        }
      };
      const onAbort = () => {
        finishError(signal?.reason);
        incoming.on("error", () => undefined);
        incoming.destroy();
      };
      cleanup = () => {
        incoming.off("data", onData);
        incoming.off("end", onEnd);
        incoming.off("error", onError);
        incoming.off("close", onClose);
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      incoming.once("end", onEnd);
      incoming.once("error", onError);
      incoming.once("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
      incoming.on("data", onData);
      incoming.pause();
    },
    pull() {
      if (!closed) {
        incoming.resume();
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      cleanup();
      incoming.on("error", () => undefined);
      incoming.destroy();
    },
  });
}

async function prepareRequestBody(
  body: RequestInit["body"],
  headers: Headers,
): Promise<{ readonly buffer?: Buffer; readonly stream?: Readable }> {
  if (body === undefined || body === null) {
    return {};
  }
  if (typeof body === "string") {
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/plain;charset=UTF-8");
    }
    const buffer = Buffer.from(body, "utf8");
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      headers.set("content-length", String(buffer.byteLength));
    }
    return { buffer };
  }
  if (body instanceof Uint8Array) {
    const buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      headers.set("content-length", String(buffer.byteLength));
    }
    return { buffer };
  }
  if (ArrayBuffer.isView(body)) {
    const buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      headers.set("content-length", String(buffer.byteLength));
    }
    return { buffer };
  }
  if (body instanceof ArrayBuffer) {
    const buffer = Buffer.from(body);
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      headers.set("content-length", String(buffer.byteLength));
    }
    return { buffer };
  }
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    const buffer = Buffer.from(body.toString(), "utf8");
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      headers.set("content-length", String(buffer.byteLength));
    }
    return { buffer };
  }
  if (body instanceof Blob) {
    if (!headers.has("content-type") && body.type) {
      headers.set("content-type", body.type);
    }
    const buffer = Buffer.from(await body.arrayBuffer());
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      headers.set("content-length", String(buffer.byteLength));
    }
    return { buffer };
  }
  if (body instanceof ReadableStream) {
    return { stream: Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>) };
  }
  const serialized = new Response(body);
  const contentType = serialized.headers.get("content-type");
  if (!headers.has("content-type") && contentType) {
    headers.set("content-type", contentType);
  }
  const buffer = Buffer.from(await serialized.arrayBuffer());
  if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
    headers.set("content-length", String(buffer.byteLength));
  }
  return { buffer };
}

function mergeRecordHeaders(
  callerHeaders: Readonly<Record<string, string>> | undefined,
  options?: { readonly stripOrigin?: boolean },
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (callerHeaders) {
    for (const [key, value] of Object.entries(callerHeaders)) {
      const lower = key.toLowerCase();
      if (options?.stripOrigin && lower === "origin") continue;
      if (apiVersionHeaderKeys.has(lower)) continue;
      merged[key] = value;
    }
  }
  Object.assign(merged, apiVersionHeaders());
  return merged;
}

/** An open connection in the place of a new one. TLS still checks who answers. */
function goOver(over: Socket, target: URL): Socket {
  if (target.protocol !== "wss:") return over;
  const host = target.hostname.replace(/^\[|\]$/gu, "");
  const servername = isIP(host) ? "" : host;
  return connectTls({ socket: over, host, servername, rejectUnauthorized: true });
}

export function createHostTransport(policy: RunnerTransportPolicy): HostTransport {
  validateRunnerTransport(policy);
  const normalizedOrigin = policy.hostOrigin.origin;
  const origin = new URL(normalizedOrigin);

  const resolveUrl = (path: string): URL => {
    const resolved = new URL(path, normalizedOrigin);
    if (resolved.origin !== normalizedOrigin || resolved.username || resolved.password) {
      throw new Error("Runner Host request left its Host origin");
    }
    return resolved;
  };

  return {
    origin,
    url: resolveUrl,

    async fetch(path: string, init?: HostFetchInit): Promise<Response> {
      const target = resolveUrl(path);
      const {
        body,
        expect: expectMode = "ok",
        headers: callerHeaders,
        method: requestedMethod,
        redirect: requestedRedirect,
        signal,
        timeoutMs,
      } = init ?? {};
      if (expectMode !== "ok" && expectMode !== "any") {
        throw new Error("Runner Host fetch expect must be 'ok' or 'any'");
      }
      if (
        requestedRedirect !== undefined &&
        requestedRedirect !== "error" &&
        requestedRedirect !== "manual"
      ) {
        throw new Error("Runner Host fetch redirect must be 'error' or 'manual'");
      }
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new Error("Runner Host fetch timeoutMs must be a positive finite number");
      }
      const redirect: "error" | "manual" = requestedRedirect ?? "error";
      const method = (requestedMethod ?? "GET").toUpperCase();
      if (body !== undefined && body !== null && (method === "GET" || method === "HEAD")) {
        throw new TypeError("Request with GET/HEAD method cannot have body.");
      }
      if (signal?.aborted) {
        throw signal.reason;
      }

      const headers = mergeFetchHeaders(callerHeaders);
      const prepared = await prepareRequestBody(body, headers);
      if (signal?.aborted) {
        prepared.stream?.destroy();
        throw signal.reason;
      }
      if (
        !prepared.buffer &&
        !prepared.stream &&
        (method === "POST" || method === "PUT" || method === "PATCH") &&
        !headers.has("content-length") &&
        !headers.has("transfer-encoding")
      ) {
        headers.set("content-length", "0");
      }

      const outgoingHeaders = headersToOutgoing(headers);
      const isHttps = target.protocol === "https:";

      // Single-attempt Node http/https execution: never auto-retries HTTP 421,
      // never follows redirects, and never imposes undici's 300s headersTimeout.
      const response = await new Promise<Response>((resolve, reject) => {
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let isSocketConnected: () => boolean = () => false;

        const clearTimer = () => {
          if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
        };

        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          clearTimer();
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          reject(
            toNetworkTransportError(error, method, normalizedOrigin, target.pathname, {
              socketConnected: isSocketConnected(),
            }),
          );
        };

        const onResponse = (incoming: IncomingMessage): void => {
          if (settled) {
            incoming.on("error", () => undefined);
            incoming.destroy();
            return;
          }
          settled = true;
          clearTimer();
          const status = incoming.statusCode ?? 0;
          if (redirect === "error" && redirectStatuses.has(status)) {
            incoming.on("error", () => undefined);
            incoming.destroy();
            reject(
              new HostTransportError({
                kind: "refused",
                method,
                origin: normalizedOrigin,
                route: target.pathname,
                status,
              }),
            );
            return;
          }
          if (status < 200 || status > 599) {
            incoming.on("error", () => undefined);
            incoming.destroy();
            reject(
              new HostTransportError({
                kind: "replyLost",
                method,
                origin: normalizedOrigin,
                route: target.pathname,
              }),
            );
            return;
          }
          try {
            const responseHeaders = incomingHeadersToWeb(incoming.rawHeaders);
            const isNullBody = method === "HEAD" || nullBodyStatuses.has(status);
            if (isNullBody) {
              incoming.resume();
              resolve(new Response(null, { headers: responseHeaders, status }));
              return;
            }
            resolve(
              new Response(incomingToWebStream(incoming, signal), {
                headers: responseHeaders,
                status,
              }),
            );
          } catch {
            incoming.on("error", () => undefined);
            incoming.destroy();
            reject(
              new HostTransportError({
                kind: "replyLost",
                method,
                origin: normalizedOrigin,
                route: target.pathname,
              }),
            );
          }
        };

        const req = isHttps
          ? httpsRequest(
              target,
              {
                headers: outgoingHeaders,
                method,
                rejectUnauthorized: true,
                ...(signal ? { signal } : {}),
              },
              onResponse,
            )
          : httpRequest(
              target,
              {
                headers: outgoingHeaders,
                method,
                ...(signal ? { signal } : {}),
              },
              onResponse,
            );
        req.setTimeout(0);
        isSocketConnected = trackSocketConnected(req, isHttps);
        req.on("error", fail);

        if (timeoutMs !== undefined) {
          timeoutTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            clearTimer();
            const connected = isSocketConnected();
            req.destroy();
            reject(
              new HostTransportError({
                code: connected ? "UND_ERR_HEADERS_TIMEOUT" : "UND_ERR_CONNECT_TIMEOUT",
                kind: connected ? "replyLost" : "unreachable",
                method,
                origin: normalizedOrigin,
                route: target.pathname,
              }),
            );
          }, timeoutMs);
          timeoutTimer.unref?.();
        }

        if (prepared.stream) {
          const upload = signal
            ? pipeline(prepared.stream, req, { signal })
            : pipeline(prepared.stream, req);
          void upload.catch(fail);
        } else if (prepared.buffer) {
          req.end(prepared.buffer);
        } else {
          req.end();
        }
      });

      if (expectMode === "ok" && !response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new HostTransportError({
          kind: isGatewayStatus(response.status) ? "gateway" : "refused",
          method,
          origin: normalizedOrigin,
          route: target.pathname,
          status: response.status,
        });
      }
      return response;
    },

    async request(path: string, init?: HostRequestInit): Promise<IncomingMessage> {
      const target = resolveUrl(path);
      const upload = init?.upload;
      const method = init?.method ?? (upload ? "PUT" : "GET");
      const signal = init?.signal;
      if (signal?.aborted) {
        throw signal.reason;
      }

      const headers = mergeRecordHeaders(init?.headers, { stripOrigin: true });
      const isHttps = target.protocol === "https:";
      return await new Promise<IncomingMessage>((resolve, reject) => {
        let settled = false;
        let uploadSourceFailure: { readonly error: unknown } | undefined;
        let isSocketConnected: () => boolean = () => false;

        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          if (uploadSourceFailure) {
            reject(uploadSourceFailure.error);
            return;
          }
          reject(
            toNetworkTransportError(error, method, normalizedOrigin, target.pathname, {
              socketConnected: isSocketConnected(),
            }),
          );
        };

        let sent: Promise<void> = Promise.resolve();
        const received = (response: IncomingMessage): void => {
          void sent.then(
            () => {
              if (settled) {
                response.destroy();
                return;
              }
              settled = true;
              resolve(response);
            },
            (error: unknown) => {
              response.destroy();
              fail(error);
            },
          );
        };

        const req = isHttps
          ? httpsRequest(
              target,
              {
                headers,
                method,
                rejectUnauthorized: true,
                ...(signal ? { signal } : {}),
              },
              received,
            )
          : httpRequest(
              target,
              {
                headers,
                method,
                ...(signal ? { signal } : {}),
              },
              received,
            );
        req.setTimeout(0);
        isSocketConnected = trackSocketConnected(req, isHttps);
        req.on("error", fail);

        if (upload) {
          async function* trackedUpload(
            source: AsyncIterable<Uint8Array>,
          ): AsyncIterable<Uint8Array> {
            try {
              for await (const chunk of source) {
                yield chunk;
              }
            } catch (error) {
              uploadSourceFailure = { error };
              throw error;
            }
          }
          sent = signal
            ? pipeline(Readable.from(trackedUpload(upload)), req, { signal })
            : pipeline(Readable.from(trackedUpload(upload)), req);
          void sent.catch(fail);
        } else {
          req.end();
        }
      });
    },

    webSocket(path: string, options?: HostWebSocketOptions): WebSocket {
      const target = resolveUrl(path);
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      const over = options?.over;
      const handshakeTimeout = options?.handshakeTimeout ?? 15_000;
      return new WebSocket(target, {
        followRedirects: false,
        headers: mergeRecordHeaders(options?.headers, { stripOrigin: true }),
        perMessageDeflate: false,
        rejectUnauthorized: true,
        ...(options?.maxPayload !== undefined ? { maxPayload: options.maxPayload } : {}),
        handshakeTimeout,
        // Only a socket the library dials itself gets the limit from it.
        ...(over
          ? { createConnection: () => goOver(over, target).setTimeout(handshakeTimeout) }
          : {}),
      });
    },
  };
}
