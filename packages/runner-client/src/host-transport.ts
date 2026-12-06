import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
  readonly handshakeTimeout?: number | undefined;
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
  "ETIMEDOUT",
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

function classifyNetworkFailure(error: unknown): {
  readonly kind: "unreachable" | "replyLost";
  readonly code: HostTransportCauseCode;
} {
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
      if (unreachableCauseCodes.has(candidate.code as HostTransportCauseCode)) {
        return { kind: "unreachable", code: candidate.code as HostTransportCauseCode };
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
): HostTransportError {
  const { kind, code } = classifyNetworkFailure(error);
  return new HostTransportError({ code, kind, method, origin, route });
}

function mergeFetchHeaders(callerHeaders: RequestInit["headers"]): Headers {
  const headers = new Headers(callerHeaders);
  for (const [key, value] of Object.entries(apiVersionHeaders())) {
    headers.set(key, value);
  }
  return headers;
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
        expect: expectMode = "ok",
        headers: callerHeaders,
        redirect: requestedRedirect,
        ...rest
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
      const redirect: "error" | "manual" = requestedRedirect ?? "error";
      const method = (rest.method ?? "GET").toUpperCase();
      const signal = rest.signal;
      if (signal?.aborted) {
        throw signal.reason;
      }

      let response: Response;
      try {
        response = await globalThis.fetch(target, {
          ...rest,
          headers: mergeFetchHeaders(callerHeaders),
          redirect,
        });
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        throw toNetworkTransportError(error, method, normalizedOrigin, target.pathname);
      }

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

      const headers = mergeRecordHeaders(init?.headers);
      return await new Promise<IncomingMessage>((resolve, reject) => {
        let settled = false;
        let uploadSourceFailure: { readonly error: unknown } | undefined;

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
          reject(toNetworkTransportError(error, method, normalizedOrigin, target.pathname));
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

        const req =
          target.protocol === "https:"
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
        req.once("error", fail);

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
      return new WebSocket(target, {
        followRedirects: false,
        headers: mergeRecordHeaders(options?.headers, { stripOrigin: true }),
        perMessageDeflate: false,
        rejectUnauthorized: true,
        ...(options?.maxPayload !== undefined ? { maxPayload: options.maxPayload } : {}),
        ...(options?.handshakeTimeout !== undefined
          ? { handshakeTimeout: options.handshakeTimeout }
          : {}),
      });
    },
  };
}
