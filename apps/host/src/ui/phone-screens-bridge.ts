import { createHash, randomUUID } from "node:crypto";
import { OpensteerError, type AppId, type AuthSessionId, type UserId } from "@opensteer/core";
import { pluginReads } from "@opensteer/protocol";
import type { RealtimeHub } from "@opensteer/orchestration";
import type { AppTheme } from "@opensteer/shared/appFrame";
import { z } from "zod";
import {
  parseOrBadRequest,
  type AppBridgeInfo,
  type AppBridgeService,
} from "../plugins/plugin-bridge.js";
import type { PluginOwnerApi } from "../plugins/plugin-owner-api.js";
import type { UiBuildService } from "./ui-build-service.js";

/**
 * The bridge a phone interface's screens call through the plugin page gateway, at their own
 * origin, with the gateway's ticket, cookie and bridge token, all bound to the build. A screen
 * runs as the person, so it calls any plugin of theirs as the person's `plugins.call` does, with
 * the same result (`unknown` is never retried), and hears each plugin's own data notices. It has
 * nothing else: no storage, no connection, no Home tools. Once the build is not the active one,
 * every call and stream ends.
 */
export interface PhoneScreensBridgeOptions {
  readonly screens: Pick<UiBuildService, "screens">;
  readonly ownerTools: Pick<PluginOwnerApi, "callTool"> | undefined;
  readonly pluginData?: { observe(pluginId: string, listener: () => void): () => void };
  /** A page id that stops being served: the interface's screens after another build is active. */
  readonly onRevoked: (listener: (appId: AppId) => void) => () => void;
  readonly realtime: Pick<RealtimeHub, "onSessionClosed">;
}

const envelopeSchema = z.strictObject({
  method: z.string().min(1).max(64),
  params: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  idempotencyStep: z.string().min(1).max(64).optional(),
});
const callSchema = pluginReads["plugins.call"].input.omit({ idempotencyKey: true });
const maxStreams = 16;
const coalesceMs = 100;
const heartbeatMs = 25_000;
const pluginKind = "plugin:";

const unavailable = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });

export class PhoneScreensBridge implements Pick<AppBridgeService, "info" | "rpc" | "openEvents"> {
  readonly #options: PhoneScreensBridgeOptions;
  readonly #streams = new Map<string, number>();
  constructor(options: PhoneScreensBridgeOptions) {
    this.#options = options;
  }

  async #active(appId: AppId) {
    if (!(await this.#options.screens.screens(appId))) throw unavailable();
  }

  async info(_userId: UserId, appId: AppId, theme: AppTheme): Promise<AppBridgeInfo> {
    await this.#active(appId);
    return {
      available: true,
      appId,
      name: "Phone interface",
      version: 1,
      latestVersion: 1,
      connectionAvailable: false,
      theme,
    };
  }

  async rpc(
    userId: UserId,
    appId: AppId,
    body: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown> {
    const envelope = parseOrBadRequest(envelopeSchema, body);
    await this.#active(appId);
    if (envelope.method !== "plugins.call")
      throw new OpensteerError({
        code: "bad_request",
        reason: "unknown-method",
        message: `A phone interface's screen calls plugins.call only, not ${envelope.method}.`,
      });
    const ownerTools = this.#options.ownerTools;
    if (!ownerTools) throw unavailable();
    const call = parseOrBadRequest(callSchema, envelope.params ?? {});
    const key = envelope.idempotencyKey ?? randomUUID();
    // The same key from the same build's screen is the same call; any other build's is not.
    const idempotencyKey = createHash("sha256")
      .update(JSON.stringify([appId, key, envelope.idempotencyStep ?? null]))
      .digest("hex");
    const { result } = await ownerTools.callTool(
      userId,
      { ...call, idempotencyKey },
      options?.signal,
    );
    return result;
  }

  async openEvents(input: {
    readonly appId: AppId;
    readonly sessionId: AuthSessionId;
    readonly kinds?: string;
    readonly signal: AbortSignal;
    readonly write: (chunk: string) => void;
    readonly end: () => void;
  }): Promise<void> {
    await this.#active(input.appId);
    const plugins = [
      ...new Set(
        (input.kinds ?? "")
          .split(",")
          .filter((kind) => kind.startsWith(pluginKind) && kind.length > pluginKind.length)
          .map((kind) => kind.slice(pluginKind.length)),
      ),
    ].slice(0, 32);
    const open = this.#streams.get(input.appId) ?? 0;
    if (open >= maxStreams)
      throw new OpensteerError({
        code: "resource_exhausted",
        reason: "app-stream-limit",
        message: "Too many open event streams for this screen.",
        retryable: true,
      });
    this.#streams.set(input.appId, open + 1);
    const pending = new Set<string>();
    const unsubs: (() => void)[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      for (const unsub of unsubs) unsub();
      const left = (this.#streams.get(input.appId) ?? 1) - 1;
      if (left > 0) this.#streams.set(input.appId, left);
      else this.#streams.delete(input.appId);
      input.end();
    };
    const write = (chunk: string) => {
      if (closed) return;
      try {
        input.write(chunk);
      } catch {
        close();
      }
    };
    const flush = () => {
      timer = undefined;
      if (closed || pending.size === 0) return;
      const kinds = [...pending].map((plugin) => pluginKind + plugin);
      pending.clear();
      write(`event: changed\ndata: ${JSON.stringify({ kinds, at: new Date().toISOString() })}\n\n`);
    };
    const heartbeat = setInterval(() => write(": heartbeat\n\n"), heartbeatMs);
    heartbeat.unref();
    if (input.signal.aborted) return close();
    const onAbort = () => close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    unsubs.push(() => input.signal.removeEventListener("abort", onAbort));
    unsubs.push(
      this.#options.onRevoked((appId) => {
        if (appId === input.appId) close();
      }),
      this.#options.realtime.onSessionClosed((sessionId) => {
        if (sessionId === input.sessionId) close();
      }),
    );
    for (const plugin of plugins) {
      const unobserve = this.#options.pluginData?.observe(plugin, () => {
        pending.add(plugin);
        if (!timer && !closed) (timer = setTimeout(flush, coalesceMs)).unref();
      });
      if (unobserve) unsubs.push(unobserve);
    }
    write(": connected\n\n");
  }
}
