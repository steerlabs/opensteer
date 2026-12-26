import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { HarnessSession } from "@opensteer/harness";
import { agentToolPayloadMaxSerializedBytes, hostInternalRoutePaths } from "@opensteer/protocol";
import { HostTransportError, type HostTransport } from "@opensteer/runner-client";
import { closeHttpServerNow, refuseConnection } from "@opensteer/shared/httpServer";
import { isRecord } from "@opensteer/shared/isRecord";

export type CredentialRouteName = "agent-tools";

export interface CredentialRoute {
  /** The Host endpoint this route stands in for. */
  readonly path?: string;
  /** The Host token current at the moment of each call; may refresh on demand. */
  readonly token: () => string | Promise<string>;
}

const allowedMethods = new Set(["DELETE", "GET", "POST"]);
const mutationMethods = new Set(["DELETE", "PATCH", "POST", "PUT"]);
const authorityEndedReason = Symbol("credential-proxy-authority-ended");
/** The Host's own limit on these routes; a larger body could only be refused there. */
const defaultMaxBodyBytes = agentToolPayloadMaxSerializedBytes + 32 * 1_024;
/** A body that has not arrived by then never will. */
const bodyReadTimeoutMs = 30_000;
// MCP's streamable HTTP transport needs these; nothing else crosses, so the
// engine's secret, cookies and hop-by-hop headers never reach the Host.
const forwardedRequestHeaders = [
  "accept",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
] as const;
const forwardedResponseHeaders = [
  "cache-control",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
] as const;

/** Inspect only the routing fields. The Host validates the original message. */
function mcpEnvelope(session: string, body: Buffer) {
  let message: unknown;
  try {
    message = JSON.parse(body.toString("utf8"));
  } catch {
    return;
  }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || !isRecord(message.params)) return;
  const cancelled = message.method === "notifications/cancelled" && message.id === undefined;
  const id = cancelled ? message.params.requestId : message.id;
  if (typeof id !== "string" && !Number.isSafeInteger(id)) return;
  const key = JSON.stringify([session, id]);
  if (cancelled) return { kind: "cancel" as const, key };
  if (message.method !== "tools/call" || typeof message.params.name !== "string") return;
  return { kind: "call" as const, key, name: message.params.name, meta: message.params._meta };
}

/**
 * Stands in for the Host's tool endpoints on loopback, for one Run. The engine
 * gets this listener's URLs and a secret that works nowhere else; the Host
 * token stays in the Runner and is read at each call, so a refreshed token
 * takes effect at once and a revoked one ends every call. Loopback is not
 * tenant isolation: the process sandbox still decides who can reach it.
 */
export class CredentialProxy {
  observeMcpCall: HarnessSession["observeMcpCall"];
  readonly #cancellations = new Map<string, () => void>();
  readonly #hostTransport: HostTransport;
  readonly #inFlight = new Set<AbortController>();
  /** Open server-to-client streams, which may last as long as the engine wants. */
  #openStreams = 0;
  readonly #maxBodyBytes: number;
  readonly #maxCalls: number;
  readonly #maxStreams: number;
  readonly #prefix = `/${randomBytes(18).toString("base64url")}`;
  readonly #routes: ReadonlyMap<
    string,
    { readonly path: string; readonly token: () => string | Promise<string> }
  >;
  readonly #secret = Buffer.from(randomBytes(32).toString("base64url"));
  readonly #server: Server;
  #closed = false;
  #listening: Promise<unknown> | null = null;
  #revoked = false;
  /** Between the Runs of a warm engine: no Run's authority stands behind it. */
  #suspended = false;

  constructor(options: {
    readonly maxBodyBytes?: number;
    /** Concurrent calls (POST and DELETE). */
    readonly maxCalls?: number;
    /** Concurrent server-to-client streams (GET), budgeted apart so they cannot starve calls. */
    readonly maxStreams?: number;
    readonly routes: Readonly<Record<CredentialRouteName, CredentialRoute>>;
    readonly hostTransport: HostTransport;
  }) {
    this.#hostTransport = options.hostTransport;
    this.#maxBodyBytes = options.maxBodyBytes ?? defaultMaxBodyBytes;
    this.#maxCalls = options.maxCalls ?? 32;
    this.#maxStreams = options.maxStreams ?? 8;
    this.#routes = new Map(
      Object.entries(options.routes).map(([name, route]) => [
        `${this.#prefix}/${name}`,
        { token: route.token, path: route.path ?? hostInternalRoutePaths.mcp },
      ]),
    );
    this.#server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    // An engine thinks for some seconds between two tool calls and sends the next one on the same
    // connection. Node would close it after five idle seconds, and a call that sets off in that
    // moment breaks: the agent hears a reset and cannot know whether it took effect. The engine
    // closes its connections itself, and `close` ends what is left.
    this.#server.keepAliveTimeout = 0;
    // A tunnel would let the engine reach anything with this listener's help.
    this.#server.on("connect", (_request, socket) => {
      refuseConnection(socket, 405, "Method Not Allowed");
    });
  }

  async start(): Promise<{
    readonly secret: string;
    readonly urls: Readonly<Record<CredentialRouteName, string>>;
  }> {
    if (this.#listening || this.#closed) throw new Error("Credential proxy cannot be started");
    this.#server.listen(0, "127.0.0.1");
    this.#listening = once(this.#server, "listening");
    await this.#listening;
    const address = this.#server.address();
    if (!address || typeof address === "string") {
      throw new Error("Credential proxy address is unavailable");
    }
    const base = `http://127.0.0.1:${address.port}${this.#prefix}`;
    return {
      secret: this.#secret.toString("utf8"),
      urls: {
        "agent-tools": `${base}/agent-tools`,
      },
    };
  }

  /** Authority ended: refuse new calls and end the open ones. */
  revoke(): void {
    this.#revoked = true;
    this.suspend();
  }

  /** Whether it can carry another Run: neither revoked nor closed. */
  get usable(): boolean {
    return !this.#revoked && !this.#closed;
  }

  /** A warm engine went idle: nothing it sends reaches the Host until the next Run resumes it. */
  suspend(): void {
    this.#suspended = true;
    this.#cancellations.clear();
    this.observeMcpCall = undefined;
    for (const call of this.#inFlight) call.abort(authorityEndedReason);
  }

  /** The next Run of a warm engine holds this proxy; its route tokens are that Run's. */
  resume(): void {
    if (this.#revoked || this.#closed) throw new Error("A revoked credential proxy cannot resume");
    this.#suspended = false;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.revoke();
    if (!this.#listening) return;
    await this.#listening.catch(() => undefined);
    // Revoked calls end their streams cleanly; give them a moment to do so
    // before dropping whatever connection is left.
    const deadline = Date.now() + 1_000;
    while (this.#inFlight.size > 0 && Date.now() < deadline) await delay(10);
    if (this.#server.listening) await closeHttpServerNow(this.#server);
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Only origin-form targets name a route here; anything else names a host.
    if (!request.url?.startsWith("/")) return reply(response, 400);
    const target = new URL(request.url, "http://127.0.0.1");
    const route = target.search ? undefined : this.#routes.get(target.pathname);
    if (!route) return reply(response, 404);
    if (!allowedMethods.has(request.method ?? "")) return reply(response, 405);
    if (!this.#authorized(request.headers.authorization)) return reply(response, 401);
    if (this.#revoked || this.#closed || this.#suspended) return reply(response, 403);
    const method = (request.method ?? "GET").toUpperCase();
    const isMutation = mutationMethods.has(method);
    const stream = method === "GET";
    const session = request.headers["mcp-session-id"];
    const mcp = method === "POST" && typeof session === "string" && session;
    // A full set of held calls must still be cancellable. Reserve one small notification
    // per call, never a second pool of tool invocations.
    const full = !stream && this.#calls() >= this.#maxCalls;
    if (
      stream
        ? this.#openStreams >= this.#maxStreams
        : full && (!mcp || this.#calls() >= 2 * this.#maxCalls)
    )
      return reply(response, 503);
    const call = new AbortController();
    this.#inFlight.add(call);
    if (stream) this.#openStreams += 1;
    response.on("close", () => call.abort());
    let forwardedUpstream = false;
    try {
      const body = await this.#readBody(
        request,
        call.signal,
        full ? Math.min(this.#maxBodyBytes, 16 * 1024) : this.#maxBodyBytes,
      );
      if (body === "too-large") return reply(response, full ? 503 : 413);
      if (body === "timed-out") return reply(response, 408);
      call.signal.throwIfAborted();
      if (mcp && (this.observeMcpCall || full)) {
        const message = mcpEnvelope(mcp, body);
        if (full && message?.kind !== "cancel") return reply(response, 503);
        if (message) this.#observe(message, response);
      }
      const forward = async (payload: Buffer) => {
        const token = await route.token();
        call.signal.throwIfAborted();
        const headers = new Headers({ authorization: `Bearer ${token}` });
        for (const name of forwardedRequestHeaders) {
          const value = request.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        forwardedUpstream = true;
        return this.#hostTransport.fetch(route.path, {
          expect: "any",
          ...(payload.length > 0 ? { body: new Uint8Array(payload) } : {}),
          headers,
          method: request.method ?? "GET",
          redirect: "manual",
          signal: call.signal,
        });
      };
      const upstream = await forward(body);
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        if (isMutation) {
          return replyOutcomeUnknown(
            response,
            "The Host returned an unexpected redirect before the reply finished; the action may have already taken effect.",
          );
        }
        return reply(response, 502, "The Host returned an unexpected redirect.");
      }
      if (upstream.status === 421) {
        await upstream.body?.cancel();
        if (isMutation) {
          return replyOutcomeUnknown(
            response,
            "The Host returned HTTP 421 Misdirected Request; the action may have already taken effect.",
          );
        }
        return reply(response, 502, "The Host returned HTTP 421 Misdirected Request.");
      }
      if ([502, 503, 504, 530].includes(upstream.status)) {
        await upstream.body?.cancel();
        if (isMutation) {
          return replyOutcomeUnknown(
            response,
            "The Host gateway failed before the reply finished; the action may have already taken effect.",
          );
        }
        return reply(response, 502, "The Host gateway failed before the reply finished.");
      }
      const outgoing: Record<string, string> = {};
      for (const name of forwardedResponseHeaders) {
        const value = upstream.headers.get(name);
        if (value !== null) outgoing[name] = value;
      }
      response.writeHead(upstream.status, outgoing);
      if (!upstream.body) {
        response.end();
        return;
      }
      const callRevoked = () =>
        call.signal.reason === authorityEndedReason || this.#revoked || this.#suspended;
      await relay(
        Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>),
        response,
        callRevoked,
        isMutation,
      );
    } catch (error) {
      // A call cut off before reaching the Host was refused; once a mutation
      // has been handed off to the Host, revocation or suspension cannot prove
      // nothing happened so it must preserve outcome_unknown.
      const revoked =
        call.signal.reason === authorityEndedReason || this.#revoked || this.#suspended;
      if (!response.headersSent) {
        if (revoked) {
          if (
            forwardedUpstream &&
            isMutation &&
            !(error instanceof HostTransportError && error.kind === "unreachable")
          ) {
            replyOutcomeUnknown(
              response,
              "This Run's tool access ended before the Host reply finished; the action may have already taken effect.",
            );
          } else {
            reply(response, 403);
          }
        } else if (error instanceof HostTransportError) {
          switch (error.kind) {
            case "unreachable":
              reply(response, 502);
              break;
            case "replyLost":
              if (isMutation) {
                replyOutcomeUnknown(
                  response,
                  "The Host connection was lost before the reply finished; the action may have already taken effect.",
                );
              } else {
                reply(response, 502, "The Host connection was lost before the reply finished.");
              }
              break;
            case "gateway":
              if (isMutation) {
                replyOutcomeUnknown(
                  response,
                  "The Host gateway failed before the reply finished; the action may have already taken effect.",
                );
              } else {
                reply(response, 502, "The Host gateway failed before the reply finished.");
              }
              break;
            case "refused":
              reply(response, error.status ?? 502);
              break;
          }
        } else {
          reply(response, 502);
        }
      } else if (revoked && !isMutation) response.end();
      else response.destroy();
    } finally {
      this.#inFlight.delete(call);
      if (stream) this.#openStreams -= 1;
    }
  }

  #calls(): number {
    return this.#inFlight.size - this.#openStreams;
  }

  /** Only MCP can say the caller gave up. A socket closing can precede that notice
   * or just mean the reply was lost. Keep no arguments or response bodies. */
  #observe(message: NonNullable<ReturnType<typeof mcpEnvelope>>, response: ServerResponse) {
    const { key } = message;
    try {
      if (message.kind === "cancel") {
        const notify = this.#cancellations.get(key);
        this.#cancellations.delete(key);
        notify?.();
        return;
      }
      const notify = this.observeMcpCall?.(message.name, message.meta);
      if (!notify) return;
      this.#cancellations.set(key, notify);
      response.once("finish", () => {
        if (this.#cancellations.get(key) === notify) this.#cancellations.delete(key);
      });
    } catch {
      // Observation cannot veto a call or its cancellation.
    }
  }

  #authorized(header: string | undefined): boolean {
    if (!header?.startsWith("Bearer ")) return false;
    const presented = Buffer.from(header.slice("Bearer ".length));
    return presented.length === this.#secret.length && timingSafeEqual(presented, this.#secret);
  }

  async #readBody(
    request: IncomingMessage,
    signal: AbortSignal,
    maxBodyBytes: number,
  ): Promise<Buffer | "timed-out" | "too-large"> {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (declared > maxBodyBytes) {
      request.resume();
      return "too-large";
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      const cleanup = () => {
        clearTimeout(timer);
        request.off("data", onData).off("end", onEnd).off("error", onError);
        signal.removeEventListener("abort", onAbort);
      };
      const onData = (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBodyBytes) tooLarge = true;
        else chunks.push(chunk);
      };
      const onEnd = () => {
        cleanup();
        resolve(tooLarge ? "too-large" : Buffer.concat(chunks));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        request.resume();
        resolve("timed-out");
      }, bodyReadTimeoutMs);
      request.on("data", onData).on("end", onEnd).on("error", onError);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Relays the Host's body to the engine. A revoked call ends cleanly, as a
 * refusal; any other upstream failure breaks the connection, so a truncated
 * body is never read as a complete one.
 */
function relay(
  source: Readable,
  response: ServerResponse,
  revoked: () => boolean,
  isMutation: boolean,
): Promise<void> {
  return new Promise((resolve) => {
    source.on("error", (error) => {
      if (revoked() && !isMutation) {
        if (!response.writableEnded) response.end();
      } else {
        response.destroy(error);
      }
      resolve();
    });
    source.on("end", () => {
      if (revoked() && isMutation) {
        response.destroy();
      } else if (!response.writableEnded) {
        response.end();
      }
      resolve();
    });
    response.on("close", () => {
      source.destroy();
      resolve();
    });
    source.pipe(response, { end: false });
  });
}

function reply(response: ServerResponse, status: number, message?: string): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      error: { code: -32_000, message: message ?? refusalMessages[status] ?? "Request refused" },
      id: null,
      jsonrpc: "2.0",
    }),
  );
}

function replyOutcomeUnknown(response: ServerResponse, message: string): void {
  response.writeHead(502, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      error: {
        code: -32_000,
        data: { code: "outcome_unknown" },
        message,
      },
      id: null,
      jsonrpc: "2.0",
    }),
  );
}

const refusalMessages: Readonly<Record<number, string>> = {
  400: "Bad request",
  401: "Unauthorized",
  403: "This Run's tool access has ended",
  404: "Not found",
  405: "Method not allowed",
  408: "The request body did not arrive in time",
  413: "The request is larger than the Host accepts",
  502: "The Host could not be reached.",
  503: "Too many concurrent tool calls",
};
