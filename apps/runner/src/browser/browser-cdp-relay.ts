import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server as HttpServer,
} from "node:http";
import { once } from "node:events";
import { RunnerIdSchema } from "@opensteer/core";
import {
  BrowserSessionIdSchema,
  HostApiErrorSchema,
  hostInternalRoutePaths,
  hostRoute,
} from "@opensteer/protocol";
import { HostTransportError, type HostTransport } from "@opensteer/runner-client";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { z } from "zod";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { closeHttpServerNow, refuseConnection } from "@opensteer/shared/httpServer";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import {
  browserAgentRequestMaxBytes,
  browserAgentResponseMaxBytes,
} from "@opensteer/protocol/browser-agent";
import { AgentToolRelayRequestSchema } from "@opensteer/protocol/agent-tool-relay";
import { BrowserAgentBackendSchema } from "@opensteer/protocol/browser-actions";

const maximumFrameBytes = 1_024 * 1_024;
const maximumBufferedBytes = 8 * 1_024 * 1_024;
const maximumConnections = 16;
/** Tool calls of a script that may wait for one of those places; a runaway loop is refused past it. */
const maximumWaitingCalls = 256;

/**
 * A Run-local relay. CDP stays at `<base>/<sessionId>`, actions use
 * `<base>/actions/<sessionId>`, and GET `<base>/backend/<sessionId>` negotiates.
 * The bearer capability never enters the model-visible process environment.
 *
 * Each client connection gets its own Host connection bound to the session its
 * path names, and the two live and close together. Nothing outlives the client
 * that opened it, so a later connection can never inherit an earlier one's
 * session. A pair stays here until both of its sockets have closed, so the
 * end of a Run can still cut one that is closing.
 */
export class BrowserCdpRelay {
  readonly #connections = new Set<RelayedConnection>();
  readonly #agentRequests = new Set<Promise<void>>();
  readonly #negotiations = new Set<AbortController>();
  readonly #http: HttpServer;
  readonly #path: string;
  readonly #upstreamToken: () => string | Promise<string>;
  readonly #hostTransport: HostTransport;
  readonly #mode: "run" | "trigger" | "watch";
  readonly #websockets = new WebSocketServer({
    maxPayload: maximumFrameBytes,
    noServer: true,
    perMessageDeflate: false,
  });
  #generation = 0;
  #closed = false;
  #closing: Promise<void> | null = null;
  #listening: Promise<unknown> | null = null;
  /** Tool calls past `maximumConnections`, oldest first: each starts when one before it ends. */
  readonly #waitingCalls: (() => void)[] = [];
  /** Between the Runs of a warm engine: no connection may open. */
  #suspended = false;

  constructor(options: {
    readonly hostTransport: HostTransport;
    readonly mode: "run" | "trigger" | "watch";
    /** The Host token current when each connection opens. */
    readonly token: () => string | Promise<string>;
  }) {
    this.#path = `/devtools/browser/${randomBytes(24).toString("base64url")}`;
    this.#upstreamToken = options.token;
    this.#hostTransport = options.hostTransport;
    this.#mode = options.mode;
    this.#http = createServer((request, response) => {
      const pathname = safePathname(request.url);
      const agentPath = pathname?.startsWith(`${this.#path}/agent/`)
        ? pathname.slice(`${this.#path}/agent/`.length)
        : undefined;
      const tools = pathname === `${this.#path}/tools/call`;
      if (this.#mode === "run" && (tools || agentPath === "pages/bind")) {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        const pending = this.#agentResponse(request, response, tools ? "tools/call" : "pages/bind");
        this.#agentRequests.add(pending);
        void pending.finally(() => this.#agentRequests.delete(pending));
        return;
      }
      const sessionId = this.#sessionIdFromPath(pathname, "backend");
      if (this.#mode !== "run" || request.method !== "GET" || !sessionId) {
        response.writeHead(404).end();
        return;
      }
      if (this.#suspended || this.#closed) {
        response.writeHead(403).end();
        return;
      }
      if (this.#negotiations.size >= maximumConnections) {
        response.writeHead(503).end();
        return;
      }
      const controller = new AbortController();
      this.#negotiations.add(controller);
      response.once("close", () => controller.abort());
      void this.#backendResponse(
        sessionId,
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      )
        .then(async (upstream) => {
          if (this.#suspended || this.#closed) {
            response.writeHead(403).end();
            return;
          }
          if (!upstream.ok) {
            const refusal = await readBoundedJson(upstream, { maximumBytes: 16_384 })
              .then((body) => z.object({ error: HostApiErrorSchema }).safeParse(body))
              .catch(() => undefined);
            if (controller.signal.aborted || this.#suspended || this.#closed) {
              response.writeHead(403).end();
              return;
            }
            response.writeHead(upstream.status, {
              "content-type": "application/json",
              "cache-control": "no-store",
            });
            response.end(
              refusal?.success
                ? JSON.stringify({ error: { message: refusal.data.error.message } })
                : undefined,
            );
            return;
          }
          const backend = BrowserAgentBackendSchema.parse(
            await readBoundedJson(upstream, { maximumBytes: 16_384 }),
          );
          if (controller.signal.aborted || this.#suspended || this.#closed) {
            response.writeHead(403).end();
            return;
          }
          if (backend.sessionId !== sessionId) throw new Error("Backend session mismatch");
          response.writeHead(200, {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
          response.end(JSON.stringify(backend));
        })
        .catch(() => {
          if (!response.destroyed) response.writeHead(502).end();
        })
        .finally(() => {
          this.#negotiations.delete(controller);
          this.#passOn();
        });
    });
    this.#http.on("upgrade", (request, socket, head) => {
      const pathname = safePathname(request.url);
      const path = this.#webSocketPath(pathname);
      if (!path) {
        refuseConnection(socket, 404, "Not Found");
        return;
      }
      if (this.#suspended) {
        refuseConnection(socket, 403, "Forbidden");
        return;
      }
      if (this.#closed || this.#connections.size >= maximumConnections) {
        refuseConnection(socket, 503, "Service Unavailable");
        return;
      }
      this.#websockets.handleUpgrade(request, socket, head, (downstream) => {
        this.#attach(downstream, path);
      });
    });
  }

  /** The base URL; clients connect to `<base>/<Browser Session ID>`. */
  async start(): Promise<string> {
    if (this.#closed || this.#listening) throw new Error("Browser CDP relay cannot be started");
    this.#http.listen(0, "127.0.0.1");
    this.#listening = once(this.#http, "listening");
    await this.#listening;
    const address = this.#http.address();
    if (!address || typeof address === "string")
      throw new Error("CDP relay address is unavailable");
    return `ws://127.0.0.1:${address.port}${this.#path}`;
  }

  /** A warm engine went idle: its connections end and none opens until the next Run. */
  suspend(): void {
    this.#suspended = true;
    this.#generation++;
    for (const negotiation of this.#negotiations) negotiation.abort();
    while (this.#waitingCalls.length) this.#waitingCalls[0]!();
    for (const connection of this.#connections) connection.dispose();
  }

  /** The next Run of a warm engine holds this relay; connections use that Run's token. */
  resume(): void {
    if (this.#closed) throw new Error("A closed CDP relay cannot resume");
    this.#suspended = false;
  }

  /** Ends every connection and the listener; every call settles when all of it has closed. */
  close(): Promise<void> {
    this.#closed = true;
    this.#generation++;
    for (const negotiation of this.#negotiations) negotiation.abort();
    while (this.#waitingCalls.length) this.#waitingCalls[0]!();
    this.#closing ??= this.#dispose();
    return this.#closing;
  }

  async #agentResponse(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
  ): Promise<void> {
    const tools = path === "tools/call";
    // A script starts as many calls as it likes, such as one for each helper it hands work to.
    while (tools && this.#negotiations.size >= maximumConnections && !this.#ended(response)) {
      if (this.#waitingCalls.length >= maximumWaitingCalls) break;
      await this.#turn(response);
    }
    try {
      await this.#answerAgent(request, response, tools);
    } finally {
      this.#passOn();
    }
  }

  async #answerAgent(
    request: IncomingMessage,
    response: ServerResponse,
    tools: boolean,
  ): Promise<void> {
    if (this.#closed || this.#suspended) {
      response.writeHead(403).end();
      return;
    }
    if (response.destroyed) return;
    if (this.#negotiations.size >= maximumConnections) {
      response.writeHead(503).end();
      return;
    }
    const generation = this.#generation;
    const controller = new AbortController();
    const deadline = request.headers["x-opensteer-deadline"];
    const deadlineAt = typeof deadline === "string" ? Number(deadline) : undefined;
    if (
      deadlineAt !== undefined &&
      (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now())
    ) {
      response.writeHead(400).end();
      return;
    }
    const signal = tools
      ? deadlineAt === undefined
        ? controller.signal
        : AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(Math.max(1, Math.min(2_147_483_647, deadlineAt - Date.now()))),
          ])
      : AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const fenced = () => this.#closed || this.#suspended || generation !== this.#generation;
    this.#negotiations.add(controller);
    response.once("close", () => controller.abort());
    const replyToolOutcomeUnknown = (message: string) => {
      response.writeHead(502, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ code: "outcome_unknown", error: message }));
    };
    let forwardedUpstream = false;
    try {
      const token = await this.#upstreamToken();
      if (fenced()) {
        response.writeHead(403).end();
        return;
      }
      const body = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const cleanup = () => {
          request.off("data", data);
          request.off("end", end);
          request.off("error", fail);
          signal.removeEventListener("abort", abort);
        };
        const fail = (error: unknown) => {
          cleanup();
          reject(error);
        };
        const abort = () => fail(signal.reason);
        const end = () => {
          cleanup();
          resolve(Buffer.concat(chunks));
        };
        const data = (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > (tools ? maximumFrameBytes : browserAgentRequestMaxBytes)) {
            response.writeHead(413).end();
            fail(new Error("Browser request exceeds its size limit"));
          } else chunks.push(chunk);
        };
        request.on("data", data);
        request.once("end", end);
        request.once("error", fail);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      signal.throwIfAborted();
      if (tools) AgentToolRelayRequestSchema.parse(JSON.parse(body.toString("utf8")));
      const route = tools
        ? hostInternalRoutePaths.agentTools
        : hostInternalRoutePaths.browserAgentPages;
      const search = new URL(request.url ?? "", "http://relay.invalid").search;
      forwardedUpstream = true;
      const upstream = await this.#hostTransport.fetch(route + search, {
        expect: "any",
        method: request.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(deadlineAt === undefined ? {} : { "x-opensteer-deadline": String(deadlineAt) }),
        },
        ...(request.method === "POST" ? { body: body.toString("utf8") } : {}),
        redirect: tools ? "manual" : "error",
        signal,
      });
      if (upstream.status === 421) {
        await upstream.body?.cancel();
        if (tools) {
          replyToolOutcomeUnknown(
            "The Host returned HTTP 421 Misdirected Request; the action may have already taken effect.",
          );
          return;
        }
        if (fenced()) {
          response.writeHead(403).end();
          return;
        }
        response.writeHead(502, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({
            error: { message: "The Host returned HTTP 421 Misdirected Request." },
          }),
        );
        return;
      }
      if (tools && upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        replyToolOutcomeUnknown(
          "The Host returned an unexpected redirect before the reply finished; the action may have already taken effect.",
        );
        return;
      }
      if (tools && [502, 503, 504, 530].includes(upstream.status)) {
        await upstream.body?.cancel();
        replyToolOutcomeUnknown(
          "The Host gateway failed before the reply finished; the action may have already taken effect.",
        );
        return;
      }
      const result = await readBoundedJson(upstream, {
        maximumBytes: tools ? maximumBufferedBytes : browserAgentResponseMaxBytes,
        signal,
      }).catch((error: unknown) => {
        if (upstream.ok) throw error;
        return undefined;
      });
      if (fenced()) {
        if (tools) {
          replyToolOutcomeUnknown(
            "This Run's tool access ended before the Host reply finished; the action may have already taken effect.",
          );
        } else {
          response.writeHead(403).end();
        }
        return;
      }
      if (tools) {
        response.writeHead(upstream.status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(result));
        return;
      }
      const refusal = z
        .object({
          error: z.object({
            message: z.string(),
            reason: z.string().max(128).optional(),
            // A device refusal names the computer and access the agent can request.
            machineId: RunnerIdSchema.optional(),
            capability: z.string().max(32).optional(),
          }),
        })
        .safeParse(result);
      response.writeHead(upstream.status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(
        JSON.stringify(
          upstream.ok
            ? result
            : {
                error: refusal.success
                  ? refusal.data.error
                  : { message: "The Host refused browser control." },
              },
        ),
      );
    } catch (error) {
      if (!response.destroyed && !response.writableEnded) {
        if (
          tools &&
          forwardedUpstream &&
          !(error instanceof HostTransportError && error.kind === "unreachable")
        ) {
          replyToolOutcomeUnknown(
            fenced()
              ? "This Run's tool access ended before the Host reply finished; the action may have already taken effect."
              : "The Host connection was lost before the reply finished; the action may have already taken effect.",
          );
        } else {
          response.writeHead(fenced() ? 403 : 502).end();
        }
      }
    } finally {
      this.#negotiations.delete(controller);
    }
  }

  /**
   * Whoever leaves hands a free place to the call that has waited longest, also when it never took
   * the place itself. Without one the call keeps its turn.
   */
  #passOn(): void {
    if (this.#negotiations.size < maximumConnections) this.#waitingCalls[0]?.();
  }

  #ended(response: ServerResponse): boolean {
    return this.#closed || this.#suspended || response.destroyed;
  }

  /** Until a call before this one ends, its caller goes away or the relay stops. */
  #turn(response: ServerResponse): Promise<void> {
    return new Promise((resolve) => {
      const go = () => {
        response.off("close", go);
        this.#waitingCalls.splice(this.#waitingCalls.indexOf(go), 1);
        resolve();
      };
      this.#waitingCalls.push(go);
      response.once("close", go);
    });
  }

  async #dispose(): Promise<void> {
    await this.#listening?.catch(() => undefined);
    await Promise.allSettled(this.#agentRequests);
    const closed = [
      new Promise<void>((resolve) => this.#websockets.close(() => resolve())),
      ...Array.from(this.#connections, (connection) => connection.closed),
    ];
    if (this.#http.listening) closed.push(closeHttpServerNow(this.#http));
    for (const connection of this.#connections) connection.dispose();
    await Promise.all(closed);
  }

  #sessionIdFromPath(pathname: string | null, kind?: "backend" | "actions"): string | null {
    const prefix = `${this.#path}/${kind ? `${kind}/` : ""}`;
    if (!pathname?.startsWith(prefix)) return null;
    const segment = pathname.slice(prefix.length);
    return BrowserSessionIdSchema.safeParse(segment).success ? segment : null;
  }

  #webSocketPath(pathname: string | null): string | null {
    if (this.#mode !== "run") {
      if (pathname !== this.#path) return null;
      return this.#mode === "trigger"
        ? hostInternalRoutePaths.triggerCdp
        : hostInternalRoutePaths.watchCdp;
    }
    const actionsSessionId = this.#sessionIdFromPath(pathname, "actions");
    const sessionId = actionsSessionId ?? this.#sessionIdFromPath(pathname);
    if (!sessionId) return null;
    return hostRoute(
      actionsSessionId
        ? hostInternalRoutePaths.browserSessionActions
        : hostInternalRoutePaths.browserSessionCdp,
      { sessionId },
    );
  }

  async #backendResponse(sessionId: string, signal: AbortSignal): Promise<Response> {
    return this.#hostTransport.fetch(
      hostRoute(hostInternalRoutePaths.browserSessionBackend, { sessionId }),
      {
        expect: "any",
        headers: { authorization: `Bearer ${await this.#upstreamToken()}` },
        signal,
      },
    );
  }

  #attach(downstream: WebSocket, path: string): void {
    // Nobody reads it until the token is here, and what nobody reads is lost.
    downstream.pause();
    const generation = this.#generation;
    void Promise.resolve()
      .then(this.#upstreamToken)
      .then((token) => {
        if (!token) throw new Error("Browser access has ended");
        if (
          this.#closed ||
          this.#suspended ||
          generation !== this.#generation ||
          downstream.readyState !== WebSocket.OPEN
        ) {
          downstream.close(1001, "Run ended");
          downstream.terminate();
          return;
        }
        const connection = new RelayedConnection(
          downstream,
          this.#hostTransport.webSocket(path, {
            headers: { authorization: `Bearer ${token}` },
            maxPayload: maximumFrameBytes,
          }),
          () => this.#connections.delete(connection),
        );
        this.#connections.add(connection);
      })
      .catch(() => {
        if (downstream.readyState === WebSocket.OPEN) {
          downstream.close(1011, "Browser token could not be resolved");
        }
        downstream.terminate();
      });
  }
}

/** One client and the Host connection opened for it. */
class RelayedConnection {
  /** Settles once both sockets have closed. */
  readonly closed: Promise<void>;
  readonly #downstream: WebSocket;
  readonly #pending: Array<{ readonly data: Buffer; readonly isBinary: boolean }> = [];
  readonly #upstream: WebSocket;
  #closed = false;
  #pendingBytes = 0;

  constructor(downstream: WebSocket, upstream: WebSocket, onClosed: () => void) {
    this.#downstream = downstream;
    this.#upstream = upstream;
    this.closed = Promise.all([socketClosed(downstream), socketClosed(upstream)]).then(() =>
      onClosed(),
    );
    downstream.on("message", (raw, isBinary) => this.#receiveDownstream(raw, isBinary));
    downstream.once("close", () => this.close(1000, "CDP client disconnected"));
    downstream.once("error", () => this.close(1011, "CDP client failed"));
    downstream.resume();
    upstream.once("open", () => {
      for (const frame of this.#pending.splice(0)) {
        sendBounded(this.#upstream, frame.data, frame.isBinary, (code, reason) =>
          this.close(code, reason),
        );
      }
      this.#pendingBytes = 0;
    });
    upstream.on("message", (raw, isBinary) => this.#receiveUpstream(raw, isBinary));
    // The Host's reason says why the session cannot be used; the client gets it verbatim.
    upstream.once("close", (code, reason) =>
      this.close(
        sendableCloseCode(code) ? code : 1011,
        reason.toString() || "Browser connection closed",
      ),
    );
    upstream.once("unexpected-response", (request, response) => {
      request.destroy();
      this.close(
        1011,
        `The Opensteer Host refused the browser connection (HTTP ${response.statusCode ?? 0})`,
      );
    });
    upstream.once("error", () => this.close(1011, "The Opensteer Host could not be reached"));
  }

  close(code: number, reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#pending.length = 0;
    closeSocket(this.#downstream, code, reason);
    closeSocket(this.#upstream, 1000, "CDP client disconnected");
  }

  /**
   * Cuts both sockets now, whatever state each is in: the Run that held them
   * has ended. An open socket is told why first, as best effort; neither
   * side's answer is waited for.
   */
  dispose(): void {
    this.#closed = true;
    this.#pending.length = 0;
    closeSocket(this.#downstream, 1001, "Run ended");
    closeSocket(this.#upstream, 1000, "CDP client disconnected");
    this.#downstream.terminate();
    this.#upstream.terminate();
  }

  #receiveDownstream(raw: RawData, isBinary: boolean): void {
    const data = rawDataBuffer(raw);
    if (data.byteLength > maximumFrameBytes) {
      this.close(1009, "CDP frame too large");
      return;
    }
    if (this.#upstream.readyState === WebSocket.OPEN) {
      sendBounded(this.#upstream, data, isBinary, (code, reason) => this.close(code, reason));
      return;
    }
    this.#pendingBytes += data.byteLength;
    if (this.#pending.length >= 64 || this.#pendingBytes > maximumBufferedBytes) {
      this.close(1013, "CDP relay input is full");
      return;
    }
    this.#pending.push({ data, isBinary });
  }

  #receiveUpstream(raw: RawData, isBinary: boolean): void {
    const data = rawDataBuffer(raw);
    if (data.byteLength > maximumFrameBytes) {
      this.close(1009, "CDP frame too large");
      return;
    }
    sendBounded(this.#downstream, data, isBinary, (code, reason) => this.close(code, reason));
  }
}

function sendBounded(
  socket: WebSocket,
  data: Buffer,
  isBinary: boolean,
  close: (code: number, reason: string) => void,
): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount + data.byteLength > maximumBufferedBytes) {
    close(1013, "CDP relay output is full");
    return;
  }
  socket.send(data, { binary: isBinary });
}

function sendableCloseCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
    (code >= 3000 && code <= 4999)
  );
}

function socketClosed(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  let bounded = reason;
  while (Buffer.byteLength(bounded, "utf8") > 123) bounded = bounded.slice(0, -1);
  if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  else if (socket.readyState === WebSocket.OPEN) socket.close(code, bounded);
}

function safePathname(value: string | undefined): string | null {
  try {
    return new URL(value ?? "", "http://relay.invalid").pathname;
  } catch {
    return null;
  }
}
