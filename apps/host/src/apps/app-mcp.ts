import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { AppRuntimeSpec, RunnerConnectionId } from "@opensteer/protocol";
import { Readable, Transform } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { requestAppHttp } from "./app-proxy.js";
import type { AppTunnelHub } from "./app-tunnel-hub.js";
import { answeredMcpError, ToolMcpClient } from "../local-servers/mcp-clients.js";

export interface AppMcpTarget {
  readonly path: string;
  readonly spec: AppRuntimeSpec;
  readonly connectionId: RunnerConnectionId;
}

/** One MCP session on the app's declared path, over the same tunnel as its page. */
export class AppMcpSession {
  readonly #client = new ToolMcpClient({ name: "opensteer-app", version: "1" });
  readonly #transport: StreamableHTTPClientTransport;
  readonly #work = new AbortController();
  readonly #signal: AbortSignal;
  #sent = false;
  #settled = true;
  #deleteStatus: number | undefined;
  #ending: Promise<boolean> | undefined;

  constructor(tunnels: Pick<AppTunnelHub, "connect">, target: AppMcpTarget, signal: AbortSignal) {
    this.#signal = signal;
    const url = new URL(target.path, "http://app.invalid");
    this.#transport = new StreamableHTTPClientTransport(url, {
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const ending = request.method === "DELETE";
        if (request.url !== url.href || !["GET", "POST", "DELETE"].includes(request.method))
          throw new Error("The MCP server must use its declared app endpoint");
        const lifetime = AbortSignal.any([
          request.signal,
          ...(ending ? [AbortSignal.timeout(3_000)] : [this.#signal, this.#work.signal]),
        ]);
        lifetime.throwIfAborted();
        this.#sent = true;
        const reply = await requestAppHttp({
          connect: (signal) => tunnels.connect(target.spec, signal, target.connectionId),
          method: request.method,
          path: target.path,
          prefix: "",
          headers: Object.fromEntries(request.headers),
          ...(request.body
            ? { body: Readable.fromWeb(request.body as ReadableStream<Uint8Array>) }
            : {}),
          signal: lifetime,
        });
        if (ending) this.#deleteStatus = reply.status;
        if (reply.status >= 300 && reply.status < 400) {
          reply.body.destroy();
          throw new Error("The MCP endpoint redirected the request");
        }
        if ([204, 205].includes(reply.status)) {
          reply.body.resume();
          return new Response(null, {
            status: reply.status,
            headers: responseHeaders(reply.headers),
          });
        }
        const body = cappedMcpBody(reply.body);
        return new Response(Readable.toWeb(body) as globalThis.ReadableStream<Uint8Array>, {
          status: reply.status,
          headers: responseHeaders(reply.headers),
        });
      },
    });
  }

  async connect(): Promise<void> {
    await this.request((client) =>
      client.connect(this.#transport as unknown as Transport, {
        signal: AbortSignal.any([this.#signal, this.#work.signal]),
        timeout: 15_000,
      }),
    );
  }

  async request<T>(send: (client: Client) => Promise<T>): Promise<T> {
    this.#work.signal.throwIfAborted();
    this.#settled = false;
    try {
      const response = await send(this.#client);
      this.#settled = true;
      return response;
    } catch (error) {
      if (answeredMcpError(error)) this.#settled = true;
      throw error;
    }
  }

  close(): Promise<boolean> {
    this.#ending ??= this.#close();
    return this.#ending;
  }

  async #close(): Promise<boolean> {
    const settled = this.#settled || !this.#sent;
    this.#work.abort();
    try {
      if (!this.#transport.sessionId) return settled;
      await this.#transport.terminateSession().catch(() => undefined);
      const status = this.#deleteStatus;
      return (
        status !== undefined &&
        ((status >= 200 && status < 300) || (settled && (status === 404 || status === 405)))
      );
    } finally {
      await this.#client.close().catch(() => undefined);
    }
  }
}

function responseHeaders(headers: Record<string, string | string[]>) {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers))
    for (const item of Array.isArray(value) ? value : [value]) result.append(name, item);
  return result;
}

function cappedMcpBody(body: Readable): Readable {
  let bytes = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) callback(new Error("The MCP response exceeded 1 MiB"));
      else callback(null, chunk);
    },
  });
  body.once("error", (error) => cap.destroy(error));
  cap.once("close", () => body.destroy());
  return body.pipe(cap);
}
