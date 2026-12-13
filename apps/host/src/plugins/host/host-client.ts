/**
 * The Home's typed client for the plugin host's routes. Each call holds a lease on the running
 * host for as long as it waits (so the host is not stopped under it), reads a bounded answer,
 * and fails with a `PluginHostError` whose kind says whether anything may have happened. A
 * caller's abort resets the connection, which the worker sees as its request's own abort.
 */
import {
  headers,
  hostHeader,
  invocationEnded,
  limits,
  routes,
  unframe,
  type CallContext,
  type Compile,
  type Input,
  type InvocationSource,
  type Output,
  type Route,
} from "@opensteer/plugin-host/protocol";
import { z } from "zod";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { PluginHostError, hostInterrupted } from "./host-error.js";
import { HostConnectionError, hostFetch, type HostBody } from "./host-transport.js";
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

export const mcpResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  error: z.object({ code: z.int(), message: z.string() }).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

/** The worker ended the invocation: only its own 410 carries `headers.ended`, never a plugin's. */
function checkInterruption(response: Response, body: unknown) {
  if (response.status !== 410 || !response.headers.has(headers.ended)) return;
  const ended = invocationEnded.safeParse(body);
  if (ended.success) throw hostInterrupted(ended.data.error.message);
}

const minute = 60_000;
/** Past an invocation's deadline the worker ends it and answers; this is the wait for that answer. */
const answerMs = 15_000;
const controlBytes = 4 * 1024 * 1024;
const errorBytes = 64 * 1024;
/** A compile answer carries the bundle as a JSON string, which escaping can double. */
const compileBytes = 2 * limits.bundleBytes + 1024 * 1024;

/** The Home's own invocation of plugin code, which the worker ends at `endsBy`. */
function internal(
  invocation: string,
  name: string,
  source: InvocationSource,
  build?: string,
): { readonly context: CallContext; readonly timeoutMs: number } {
  const ms = limits.invocationMs[source];
  return {
    context: {
      invocation,
      via: "home",
      reference: null,
      kind: "internal",
      name,
      endsBy: Date.now() + ms,
      ...(build === undefined ? {} : { build }),
    },
    timeoutMs: ms + answerMs,
  };
}

/** Draining a plugin's running invocations ends within the stop grace, cooperative or not. */
const drainMs = limits.stopGraceMs + minute;

export class PluginHostClient {
  readonly #host: { lease(signal?: AbortSignal): Promise<HostLease> };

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
      { plugin, ...internal(invocation, "prepare", "migrate", build), signal },
    );
  }

  /**
   * Makes `build` the plugin's active build, once the invocations of the build before have
   * ended. It runs no plugin code: the Home wakes the new build when its first wake is due.
   */
  activate(plugin: string, build: string, signal?: AbortSignal) {
    return this.#route("/__host/activate", { build }, { plugin, signal, timeoutMs: drainMs });
  }

  /**
   * Runs the active build's due background work under `invocation`, the grant the Home issued
   * for it. The worker runs one wake per plugin at a time and refuses another meanwhile.
   */
  wake(plugin: string, build: string, invocation: string, signal?: AbortSignal) {
    return this.#route(
      "/__host/wake",
      { build },
      { plugin, ...internal(invocation, "wake", "wake", build), signal },
    );
  }

  /** Stops the running wake without retiring the plugin or losing its stored work. */
  stopWake(plugin: string, signal?: AbortSignal) {
    return this.#route("/__host/stop-wake", undefined, { plugin, signal, timeoutMs: drainMs });
  }

  accountEvent(
    plugin: string,
    input: Input<"/__host/account-event">,
    invocation: string,
    signal?: AbortSignal,
  ) {
    return this.#route("/__host/account-event", input, {
      plugin,
      ...internal(invocation, "account-event", "hook", input.build),
      signal,
    });
  }

  checkAccount(plugin: string, input: Input<"/__host/check-account">, signal?: AbortSignal) {
    return this.#route("/__host/check-account", input, {
      plugin,
      ...internal(input.invocation, "check-account", "check", input.build),
      signal,
    });
  }

  run(plugin: string, input: Input<"/__host/run">, invocation: string, signal?: AbortSignal) {
    return this.#route("/__host/run", input, {
      plugin,
      ...internal(invocation, `run:${input.action}`, "run", input.build),
      signal,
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
    return this.#route("/__host/remove", undefined, { plugin, signal, timeoutMs: drainMs });
  }

  /**
   * Sends one HTTP request to the plugin and answers its response as it streams. The host stays
   * leased until the body is read or cancelled; the body fails with an `interrupted` error when
   * the host stops under it or the plugin's answer is cut short. Cancelling the body, or the
   * caller's signal before the body is read, ends the invocation in the worker. Any status is
   * the plugin's own answer. The worker ends the call at `timeoutMs` (at most
   * `limits.invocationMs.call`) whatever its plugin code does; code left running then can no
   * longer reach the plugin's data, accounts or the Home.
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
      if (name !== "authorization" && !hostHeader(name)) own.append(name, value);
    const ms = Math.min(options.timeoutMs ?? limits.invocationMs.call, limits.invocationMs.call);
    own.set(headers.build, call.build);
    own.set(
      headers.context,
      JSON.stringify({ ...call.context, build: call.build, endsBy: Date.now() + ms }),
    );
    if (call.caller !== null) own.set(headers.caller, call.caller);
    // workerd does not tell the worker when the Home drops a response, so the Home says it: a
    // caller that leaves, or stops reading, ends the invocation and its credential handles now.
    let finished = false;
    const finish = () => {
      finished = true;
      options.signal?.removeEventListener("abort", abandon);
    };
    const abandon = () => {
      if (finished) return;
      finish();
      // The worker answers once the call has ended, within the stop grace.
      void this.#route(
        "/__host/stop-call",
        { invocation: call.context.invocation },
        { plugin, signal: undefined, timeoutMs: limits.stopGraceMs + answerMs },
      ).catch(() => {});
    };
    options.signal?.addEventListener("abort", abandon, { once: true });
    const { response, release, settle, cancel } = await this.#exchange({
      path: request.path,
      method: request.method as "GET" | "POST",
      plugin,
      headers: Object.fromEntries(own),
      ...(request.body === undefined ? {} : { body: request.body }),
      timeoutMs: ms + answerMs,
      maximumBytes: 0,
      signal: options.signal,
    }).catch((error: unknown) => {
      if (!options.signal?.aborted) finish();
      throw error;
    });
    if (!response.body) {
      finish();
      release();
      return response;
    }
    const answered = new Headers(response.headers);
    answered.delete(headers.framed);
    const cut = new Error("The plugin's answer ended before its end frame.");
    const reader = (
      response.headers.has(headers.framed) ? unframe(response.body, () => cut) : response.body
    ).getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish();
            release();
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          if (!options.signal?.aborted) finish();
          controller.error(
            settle(error, error === cut ? "The plugin's answer was cut short." : undefined),
          );
          release();
        }
      },
      async cancel(reason) {
        abandon();
        cancel();
        release();
        await reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: answered,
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
    const contentType = response.headers.get("content-type") ?? "";
    const parse = (): unknown => {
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
      return answers.length === 1 ? answers[0] : undefined;
    };
    let body: unknown;
    try {
      body = parse();
    } catch {
      // The status still distinguishes a pre-dispatch refusal from a broken plugin.
    }
    checkInterruption(response, body);
    if (response.ok && body !== undefined) return body;
    if (!response.ok) {
      const answer = mcpResponse.safeParse(body);
      if (
        answer.success &&
        answer.data.id === message.id &&
        answer.data.error &&
        !answer.data.result
      )
        return body;
      throw new PluginHostError(
        response.headers.has(headers.refused) ? "refused" : "plugin",
        `The plugin's MCP endpoint answered ${response.status}: ${text.slice(0, 500)}`,
      );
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
          checkInterruption(response, parsed);
          if (typeof parsed.error === "string") message = parsed.error;
        } catch (error) {
          if (error instanceof PluginHostError) throw error;
          // A plain-text refusal is its own message.
        }
        if (path === "/__host/prepare" && response.status === 503)
          throw new PluginHostError("prepare-interrupted", message);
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
   * Replay only an unsent, repeatable request, and only on a confirmed replacement.
   * An interrupted request may already have had side effects.
   */
  async #exchange(exchange: Exchange) {
    const timeout = AbortSignal.timeout(exchange.timeoutMs);
    const cancelled = new AbortController();
    const signal = AbortSignal.any([
      timeout,
      cancelled.signal,
      ...(exchange.signal ? [exchange.signal] : []),
    ]);
    const beforeSend = (error: unknown): never => {
      if (timeout.aborted && error === timeout.reason)
        throw new PluginHostError("not-started", "The plugin host was not ready in time.", {
          cause: error,
        });
      throw error;
    };
    for (let attempt = 1; ; attempt += 1) {
      const lease = await this.#host.lease(signal).catch(beforeSend);
      let answered = false;
      const settle = (
        error: unknown,
        detail = "The connection to the plugin host broke.",
      ): unknown => {
        if (exchange.signal?.aborted) return exchange.signal.reason;
        if (lease.lost.aborted) return lease.lost.reason;
        if (!cancelled.signal.aborted) {
          // A cut answer is the worker's own, which says when it left plugin code running (here
          // or in the probe's health answer). A host that gave no answer in time may have.
          if (!answered || timeout.aborted) lease.codeLingers();
          void lease.check().catch(() => {});
        }
        if (timeout.aborted) return hostInterrupted("The plugin host did not answer in time.");
        return hostInterrupted(detail, error);
      };
      try {
        const response = await hostFetch(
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
          lease.lost,
        );
        lease.answered();
        answered = true;
        if (response.headers.has(headers.lingering)) lease.codeLingers();
        // A caller may abandon a backpressured body without another pull.
        // Cancellation and the deadline must release that lease on their own.
        if (signal.aborted) lease.release();
        else signal.addEventListener("abort", lease.release, { once: true });
        const release = () => {
          if (signal.aborted) return;
          signal.removeEventListener("abort", lease.release);
          lease.release();
        };
        return { response, release, settle, cancel: () => cancelled.abort() };
      } catch (error) {
        try {
          if (!(error instanceof HostConnectionError)) throw settle(error);
          if (signal.aborted) beforeSend(signal.reason);
          if (attempt === 1 && !(exchange.body instanceof ReadableStream)) {
            // Keep this lease until the supervisor can distinguish a failed
            // connection from an exited host. Released leases never signal loss.
            if (!lease.lost.aborted) await lease.check(signal).catch(beforeSend);
            if (signal.aborted) beforeSend(signal.reason);
            if (lease.lost.aborted) continue;
          }
          throw new PluginHostError("not-started", error.message, { cause: error.cause });
        } finally {
          lease.release();
        }
      }
    }
  }
}
