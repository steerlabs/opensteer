/**
 * The Home's typed client for the plugin host's routes. Each call holds a lease on the running
 * host for as long as it waits (so the host is not stopped under it), reads a bounded answer,
 * and fails with a `PluginHostError` whose kind says whether anything may have happened. A
 * caller's abort resets the connection, which the worker sees as its request's own abort.
 */
import { Agent } from "node:http";
import {
  headers,
  limits,
  routes,
  type CallContext,
  type Compile,
  type Input,
  type Output,
  type Route,
} from "@opensteer/plugin-host/protocol";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { isNodeError } from "@opensteer/shared/nodeError";
import { PluginHostError, hostInterrupted } from "./host-error.js";
import { hostFetch, type HostBody } from "./host-transport.js";
import type { HostLease } from "./host-process.js";

/** Who a plugin request is for and which build answers it. */
export interface HostCall {
  readonly build: string;
  /** The person the plugin acts for, or null for its own work. */
  readonly caller: string | null;
  readonly context: CallContext;
}

export interface HostRequest {
  /** The path and query inside the plugin, such as `/mcp` or `/items?limit=5`. */
  readonly path: string;
  readonly method: string;
  readonly headers?: HeadersInit;
  readonly body?: HostBody;
}

interface Exchange {
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly plugin?: string;
  readonly headers?: Record<string, string>;
  readonly body?: HostBody;
  readonly timeoutMs: number;
  readonly maximumBytes: number;
  readonly signal: AbortSignal | undefined;
}

/** The MCP revision plugins answer at `/mcp`: stateless, one JSON-RPC request per HTTP request. */
export const mcpRevision = "2026-07-28";

const minute = 60_000;
const controlBytes = 4 * 1024 * 1024;
const errorBytes = 64 * 1024;
/** A compile answer carries the bundle as a JSON string, which escaping can double. */
const compileBytes = 2 * limits.bundleBytes + 1024 * 1024;

function internal(invocation: string, name: string, build?: string): CallContext {
  return {
    invocation,
    via: "home",
    reference: null,
    kind: "internal",
    name,
    ...(build === undefined ? {} : { build }),
  };
}

const refused = (error: unknown) => isNodeError(error) && error.code === "ECONNREFUSED";

export class PluginHostClient {
  readonly #host: { lease(signal?: AbortSignal): Promise<HostLease> };
  // One connection per request: workerd may close an idle one just as the Home reuses it, which
  // would read as an interrupted call that never reached the host.
  readonly #agent = new Agent({ keepAlive: false });

  constructor(host: { lease(signal?: AbortSignal): Promise<HostLease> }) {
    this.#host = host;
  }

  health(signal?: AbortSignal): Promise<Output<"/__host/health">> {
    return this.#route("/__host/health", undefined, { signal, timeoutMs: 5_000 });
  }

  /** Compiles a plugin's source into a build. A refused source answers `ok: false`, not an error. */
  compile(input: Compile, signal?: AbortSignal): Promise<Output<"/__host/compile">> {
    return this.#route("/__host/compile", input, {
      signal,
      timeoutMs: limits.compileMs + minute,
      maximumBytes: compileBytes,
    });
  }

  /** Describes `build` and runs its new migrations on the plugin's database. */
  prepare(plugin: string, build: string, invocation: string, signal?: AbortSignal) {
    return this.#route(
      "/__host/prepare",
      { build },
      {
        plugin,
        context: internal(invocation, "prepare", build),
        signal,
        timeoutMs: 5 * minute,
      },
    );
  }

  /**
   * Makes `build` the plugin's active build and wakes it once. `invocation` becomes the plugin's
   * background invocation, which its alarms use until the next activation.
   */
  activate(plugin: string, build: string, invocation: string, signal?: AbortSignal) {
    return this.#route(
      "/__host/activate",
      { build },
      {
        plugin,
        context: internal(invocation, "activate", build),
        signal,
        timeoutMs: 2 * minute,
      },
    );
  }

  /** Wakes the plugin's active build: under `invocation`, or its background invocation. */
  wake(plugin: string, invocation?: string, signal?: AbortSignal) {
    return this.#route("/__host/wake", undefined, {
      plugin,
      ...(invocation === undefined ? {} : { context: internal(invocation, "wake") }),
      signal,
      timeoutMs: 2 * minute,
    });
  }

  /** Interrupt the current runner without retiring the plugin or losing its stored work. */
  stopWake(plugin: string, signal?: AbortSignal) {
    return this.#route("/__host/stop-wake", undefined, { plugin, signal, timeoutMs: 2 * minute });
  }

  accountEvent(
    plugin: string,
    input: Input<"/__host/account-event">,
    invocation: string,
    signal?: AbortSignal,
  ) {
    return this.#route("/__host/account-event", input, {
      plugin,
      context: internal(invocation, "account-event", input.build),
      signal,
      timeoutMs: 2 * minute,
    });
  }

  checkAccount(plugin: string, input: Input<"/__host/check-account">, signal?: AbortSignal) {
    return this.#route("/__host/check-account", input, {
      plugin,
      context: internal(input.invocation, "check-account", input.build),
      signal,
      timeoutMs: 2 * minute,
    });
  }

  run(plugin: string, input: Input<"/__host/run">, invocation: string, signal?: AbortSignal) {
    return this.#route("/__host/run", input, {
      plugin,
      context: internal(invocation, `run:${input.action}`, input.build),
      signal,
      timeoutMs: 2 * minute,
    });
  }

  /** A read-only query on the plugin's database, bounded by its own limits. */
  query(plugin: string, input: Input<"/__host/query">, signal?: AbortSignal) {
    return this.#route("/__host/query", input, {
      plugin,
      signal,
      timeoutMs: minute,
      maximumBytes: Math.min(Math.max(input.maxBytes * 2, controlBytes), 64 * 1024 * 1024),
    });
  }

  /** Deletes everything the host keeps for the plugin. Idempotent. */
  remove(plugin: string, signal?: AbortSignal) {
    return this.#route("/__host/remove", undefined, { plugin, signal, timeoutMs: 2 * minute });
  }

  /**
   * Sends one HTTP request to the plugin and answers its response as it streams. The host stays
   * leased until the body is read or cancelled; the body fails with an `interrupted` error when
   * the host stops under it. Any status is the plugin's own answer.
   */
  async serve(
    plugin: string,
    call: HostCall,
    request: HostRequest,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<Response> {
    // Only the Home names the plugin, caller and call; the worker strips identity of its own.
    const own = new Headers();
    for (const [name, value] of new Headers(request.headers))
      if (name !== "authorization" && !name.startsWith("x-opensteer-plugin"))
        own.append(name, value);
    own.set(headers.build, call.build);
    own.set(headers.context, JSON.stringify({ ...call.context, build: call.build }));
    if (call.caller !== null) own.set(headers.caller, call.caller);
    const { response, release, settle } = await this.#exchange({
      path: request.path,
      method: request.method as "GET" | "POST",
      plugin,
      headers: Object.fromEntries(own),
      ...(request.body === undefined ? {} : { body: request.body }),
      timeoutMs: options.timeoutMs ?? 5 * minute,
      maximumBytes: 0,
      signal: options.signal,
    });
    const upstream = response.body;
    if (!upstream) {
      release();
      return response;
    }
    const reader = upstream.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          release();
          controller.error(settle(error));
        }
      },
      async cancel(reason) {
        release();
        await reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /**
   * One MCP request to the plugin's `/mcp`, answered as its JSON-RPC response (from a JSON body,
   * or the matching message of an event stream). A host failure is an error; a plugin's own
   * JSON-RPC error is an answer.
   */
  async mcp(
    plugin: string,
    call: HostCall,
    message: { readonly id: string | number; readonly method: string; readonly params?: unknown },
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly maximumBytes?: number;
      readonly onToolsChanged?: () => void;
    } = {},
  ): Promise<unknown> {
    const params = message.params as { name?: unknown; uri?: unknown } | undefined;
    const name = message.method === "resources/read" ? params?.uri : params?.name;
    const response = await this.serve(
      plugin,
      call,
      {
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": mcpRevision,
          "mcp-method": message.method,
          ...(typeof name === "string" ? { "mcp-name": name } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      },
      options,
    );
    const text = new TextDecoder().decode(
      await readBoundedResponse(response, {
        maximumBytes: options.maximumBytes ?? 16 * 1024 * 1024,
        sizeError: () => new PluginHostError("plugin", "The plugin's answer is too large"),
      }),
    );
    if (!response.ok)
      throw new PluginHostError(
        response.status < 500 ? "refused" : "plugin",
        `The plugin's MCP endpoint answered ${response.status}: ${text.slice(0, 500)}`,
      );
    const contentType = response.headers.get("content-type") ?? "";
    try {
      if (!contentType.startsWith("text/event-stream")) return JSON.parse(text);
      const messages = text
        .split(/\r?\n\r?\n/u)
        .map((event) =>
          event
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n"),
        )
        .filter(Boolean)
        .map((data) => JSON.parse(data) as { id?: unknown; method?: unknown });
      if (
        messages.some(
          (item) => item.id === undefined && item.method === "notifications/tools/list_changed",
        )
      )
        options.onToolsChanged?.();
      const answers = messages.filter((item) => item.id === message.id);
      if (answers.length === 1) return answers[0];
    } catch {
      // Reported below.
    }
    throw new PluginHostError("plugin", "The plugin's MCP endpoint answered no JSON-RPC response");
  }

  async #route<R extends Route>(
    path: R,
    input: Input<R>,
    options: {
      readonly plugin?: string;
      readonly context?: CallContext;
      readonly signal: AbortSignal | undefined;
      readonly timeoutMs: number;
      readonly maximumBytes?: number;
    },
  ): Promise<Output<R>> {
    const get = path === "/__host/health";
    const { response, release, settle } = await this.#exchange({
      path,
      method: get ? "GET" : "POST",
      ...(options.plugin === undefined ? {} : { plugin: options.plugin }),
      headers: {
        ...(get ? {} : { "content-type": "application/json" }),
        ...(options.context ? { [headers.context]: JSON.stringify(options.context) } : {}),
      },
      ...(get || input === undefined ? {} : { body: JSON.stringify(input) }),
      timeoutMs: options.timeoutMs,
      maximumBytes: options.maximumBytes ?? controlBytes,
      signal: options.signal,
    });
    try {
      const ok = response.ok;
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedResponse(response, {
          maximumBytes: ok ? (options.maximumBytes ?? controlBytes) : errorBytes,
          sizeError: () => new PluginHostError("plugin", "The plugin host's answer is too large"),
        });
      } catch (error) {
        if (error instanceof PluginHostError) throw error;
        throw settle(error);
      }
      const text = new TextDecoder().decode(bytes);
      if (!ok) {
        let message = text.slice(0, 2_000);
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          if (typeof parsed.error === "string") message = parsed.error;
        } catch {
          // A plain-text refusal is its own message.
        }
        throw new PluginHostError(response.status < 500 ? "refused" : "plugin", message);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new PluginHostError("plugin", `The plugin host answered ${path} with invalid JSON`);
      }
      const checked = routes[path].output.safeParse(parsed);
      if (!checked.success)
        throw new PluginHostError("plugin", `The plugin host answered ${path} out of shape`);
      return checked.data as Output<R>;
    } finally {
      release();
    }
  }

  /**
   * Sends one request on a lease. Answers once headers arrive; the body is the caller's. A host
   * whose port refuses the connection has ended before the supervisor heard so; nothing was
   * sent, so the request goes once more to the host that replaces it.
   */
  async #exchange(exchange: Exchange) {
    const timeout = AbortSignal.timeout(exchange.timeoutMs);
    const callerSignals = exchange.signal ? [exchange.signal] : [];
    const resendable = !(exchange.body instanceof ReadableStream);
    for (let attempt = 1; ; attempt += 1) {
      const lease = await this.#host.lease(AbortSignal.any([timeout, ...callerSignals]));
      const signal = AbortSignal.any([lease.lost, timeout, ...callerSignals]);
      /** Why the exchange failed, said from the side that ended it. */
      const settle = (error: unknown): unknown => {
        if (exchange.signal?.aborted) return exchange.signal.reason;
        if (lease.lost.aborted) return lease.lost.reason;
        if (timeout.aborted) return hostInterrupted("The plugin host did not answer in time.");
        return hostInterrupted("The connection to the plugin host broke.", error);
      };
      try {
        const response = await hostFetch(
          this.#agent,
          `${lease.url}${exchange.path}`,
          {
            method: exchange.method,
            headers: {
              ...exchange.headers,
              authorization: `Bearer ${lease.token}`,
              ...(exchange.plugin === undefined ? {} : { [headers.plugin]: exchange.plugin }),
            },
            ...(exchange.body === undefined ? {} : { body: exchange.body }),
          },
          signal,
        );
        return { response, release: lease.release, settle };
      } catch (error) {
        if (!refused(error) || exchange.signal?.aborted || timeout.aborted) {
          lease.release();
          throw settle(error);
        }
        const retry = attempt === 1 && resendable;
        if (retry) {
          // The lease stays held while waiting: the supervisor ends only the leases it still holds.
          const ended = AbortSignal.any([
            lease.lost,
            timeout,
            ...callerSignals,
            AbortSignal.timeout(5_000),
          ]);
          await new Promise((resolve) => {
            if (ended.aborted) resolve(undefined);
            else ended.addEventListener("abort", resolve, { once: true });
          });
        }
        lease.release();
        if (retry && lease.lost.aborted && !timeout.aborted && !exchange.signal?.aborted) continue;
        throw new PluginHostError("not-started", "The plugin host was not listening", {
          cause: error,
        });
      }
    }
  }
}
