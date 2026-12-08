import { createHash, randomUUID } from "node:crypto";
import { grantOffersTool } from "@opensteer/agent-tools";
import {
  agentGrantAllows,
  agentGrantAllowsTasks,
  AppKvKeySchema,
  OpensteerError,
  OpensteerErrorCodeSchema,
  TabIdSchema,
  ThreadIdSchema,
  TriggerIdSchema,
  type AppId,
  type AuthSessionId,
  type UserId,
} from "@opensteer/core";
import {
  PluginStore,
  TabStore,
  connectionDirectoryScope,
  type OpensteerStore,
  type PluginHostingStore,
} from "@opensteer/database";
import type { RealtimeHub } from "@opensteer/orchestration";
import type { AppTheme } from "@opensteer/shared/appFrame";
import { z } from "zod";
import { agentCommandScope } from "../commands/dispatch.js";
import { PluginHomeTools, type PluginHomeToolService } from "./plugin-home-tools.js";
import type { PluginOwnerApi } from "./plugin-owner-api.js";
import { callOwnPluginTool } from "./plugin-own-tools.js";
import { tabReadAuthority } from "../tabs/tab-authority.js";

/** `plugin`: the page's own plugin said its data changed (`ctx.opensteer.changed()`). */
export type AppBridgeEventKind =
  "tasks" | "tabs" | "requests" | "apps" | "automations" | "connections" | "kv" | "plugin";

export interface AppBridgeInfo {
  readonly available: true;
  readonly appId: AppId;
  readonly name: string;
  readonly version: number;
  readonly latestVersion: number;
  readonly connectionAvailable: boolean;
  readonly theme: AppTheme;
}

export interface AppBridgeServiceOptions {
  readonly kv: Pick<PluginHostingStore, "kvGet" | "kvList" | "kvSet" | "kvDelete">;
  /** A plugin's version changed or it was removed: its open streams end. */
  readonly onRevoked: (listener: (appId: AppId) => void) => () => void;
  readonly store: Pick<OpensteerStore, "database">;
  readonly agentTools: PluginHomeToolService;
  readonly ownerTools?: Pick<PluginOwnerApi, "callTool"> | undefined;
  readonly realtime: Pick<
    RealtimeHub,
    "observe" | "observeScopes" | "observeResources" | "onSessionClosed"
  >;
  /** A plugin's own data notices, already coalesced by the Home. */
  readonly pluginData?: { observe(pluginId: string, listener: () => void): () => void };
  readonly now?: () => number;
}

const maxConcurrentStreamsPerApp = 16;
const sseCoalesceMs = 100;
const sseHeartbeatMs = 25_000;

const rpcEnvelopeSchema = z.strictObject({
  method: z.string().min(1).max(64),
  params: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  idempotencyStep: z.string().min(1).max(64).optional(),
});

const kvGetParamsSchema = z.strictObject({
  key: AppKvKeySchema,
});

const kvSetParamsSchema = z.strictObject({
  key: AppKvKeySchema,
  value: z.unknown(),
});

const kvDeleteParamsSchema = z.strictObject({
  key: AppKvKeySchema,
});

const kvListParamsSchema = z.strictObject({
  prefix: z.string().max(128).optional(),
});

const toolCallParamsSchema = z.strictObject({
  name: z.string().min(1).max(240),
  input: z.record(z.string(), z.unknown()),
});

const connectionActivityParamsSchema = z.strictObject({
  connectionId: z.string().min(1).max(255),
  before: z.string().max(255).optional(),
});

const connectionListResultSchema = z.object({
  connections: z.array(
    z
      .object({
        id: z.string(),
        name: z.string(),
        clientName: z.string(),
        verified: z.boolean(),
        state: z.string(),
        connectedAt: z.string(),
        lastOperationAt: z.string().nullable(),
      })
      .transform(({ clientName, ...summary }) => ({ ...summary, client: clientName })),
  ),
});

export function parseOrBadRequest<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new OpensteerError({
      code: "bad_request",
      message: parsed.error.issues[0]?.message ?? "Invalid app API request.",
    });
  }
  return parsed.data;
}

export class AppBridgeService {
  readonly #kv: AppBridgeServiceOptions["kv"];
  readonly #onRevoked: AppBridgeServiceOptions["onRevoked"];
  readonly #store: AppBridgeServiceOptions["store"];
  readonly #homeTools: PluginHomeTools;
  readonly #ownerTools: AppBridgeServiceOptions["ownerTools"];
  readonly #realtime: AppBridgeServiceOptions["realtime"];
  readonly #pluginData: AppBridgeServiceOptions["pluginData"];
  readonly #now: () => number;

  readonly #streams = new Map<string, Set<AbortController>>();
  readonly #kvListeners = new Map<string, Set<() => void>>();

  constructor(options: AppBridgeServiceOptions) {
    this.#kv = options.kv;
    this.#onRevoked = options.onRevoked;
    this.#store = options.store;
    this.#homeTools = new PluginHomeTools(options.store.database, options.agentTools);
    this.#ownerTools = options.ownerTools;
    this.#realtime = options.realtime;
    this.#pluginData = options.pluginData;
    this.#now = options.now ?? (() => Date.now());
  }

  async info(
    userId: UserId,
    appId: AppId,
    theme: AppTheme,
    calledVersion?: number,
    generation?: number,
  ): Promise<AppBridgeInfo> {
    const plugin = await this.#active(userId, appId, calledVersion, generation);
    return {
      available: true,
      appId,
      name: plugin.name,
      version: plugin.version,
      latestVersion: plugin.latestVersion,
      connectionAvailable: Boolean(
        await this.#homeTools.caller({
          userId,
          pluginId: appId,
          version: plugin.version,
          generation: plugin.activationGeneration,
        }),
      ),
      theme,
    };
  }

  async #active(userId: UserId, appId: AppId, calledVersion?: number, generation?: number) {
    const plugin = await new PluginStore(this.#store.database).get(userId, appId);
    if (!plugin?.activeVersion) throw unavailable();
    if (
      (calledVersion !== undefined && calledVersion !== plugin.activeVersion) ||
      (generation !== undefined && generation !== plugin.activationGeneration)
    )
      throw new OpensteerError({
        code: "forbidden",
        reason: "app-version-changed",
        message: "This app version is no longer active. Reload the app.",
      });
    return { ...plugin, version: plugin.activeVersion };
  }

  async rpc(
    userId: UserId,
    appId: AppId,
    body: unknown,
    options?: {
      readonly calledVersion?: number;
      readonly generation?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<unknown> {
    const envelope = parseOrBadRequest(rpcEnvelopeSchema, body);
    const plugin = await this.#active(userId, appId, options?.calledVersion, options?.generation);
    const binding = {
      userId,
      pluginId: appId,
      version: plugin.version,
      generation: plugin.activationGeneration,
    };
    const params = envelope.params ?? {};
    const key = envelope.idempotencyKey ?? randomUUID();
    const operationKey = envelope.idempotencyStep
      ? createHash("sha256")
          .update(JSON.stringify([key, envelope.idempotencyStep]))
          .digest("hex")
      : key;
    switch (envelope.method) {
      case "kv.get": {
        const { key } = parseOrBadRequest(kvGetParamsSchema, params);
        return { entry: await this.#kv.kvGet(userId, appId, key) };
      }
      case "kv.list": {
        const { prefix } = parseOrBadRequest(kvListParamsSchema, params);
        return { entries: await this.#kv.kvList(userId, appId, prefix) };
      }
      case "kv.set": {
        const { key, value } = parseOrBadRequest(kvSetParamsSchema, params);
        const entry = await this.#kv.kvSet(userId, appId, key, value);
        this.#notifyKv(appId);
        return { entry };
      }
      case "kv.delete": {
        const { key } = parseOrBadRequest(kvDeleteParamsSchema, params);
        const deleted = await this.#kv.kvDelete(userId, appId, key);
        if (deleted) this.#notifyKv(appId);
        return { deleted };
      }
      case "connections.list":
      case "connections.activity": {
        const list = envelope.method === "connections.list";
        const input = list
          ? parseOrBadRequest(z.strictObject({}), params)
          : parseOrBadRequest(connectionActivityParamsSchema, params);
        const result = await this.#homeTools.call(
          binding,
          "opensteer_state",
          {
            area: "connections",
            ...input,
          },
          {
            operationKey,
            ...(options?.signal ? { signal: options.signal } : {}),
          },
        );
        const output = "structuredContent" in result ? result.structuredContent : undefined;
        const error = z
          .object({ code: OpensteerErrorCodeSchema, message: z.string() })
          .safeParse(output?.error);
        if (error.success) throw new OpensteerError(error.data);
        if (!output || !("view" in output) || !output.view)
          throw new OpensteerError({
            code: "internal",
            message: "Could not read the Agents directory.",
          });
        return list ? connectionListResultSchema.parse(output.view) : output.view;
      }
      case "home.tools.list": {
        parseOrBadRequest(z.strictObject({}), params);
        return { tools: await this.#homeTools.list(binding) };
      }
      case "home.tools.call": {
        const { name, input } = parseOrBadRequest(toolCallParamsSchema, params);
        return this.#homeTools.call(binding, name, input, {
          operationKey,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      }
      case "tools.call": {
        const ownerTools = this.#ownerTools;
        if (!ownerTools) throw unavailable();
        const { name, input } = parseOrBadRequest(toolCallParamsSchema, params);
        return callOwnPluginTool(
          {
            call: (call, signal, generation) =>
              ownerTools.callTool(userId, call, signal, generation),
          },
          appId,
          name,
          input,
          {
            version: plugin.version,
            generation: binding.generation,
            operationKey,
            ...(options?.signal ? { signal: options.signal } : {}),
          },
        );
      }
      default:
        throw new OpensteerError({
          code: "bad_request",
          reason: "unknown-method",
          message: `Unknown app API method: ${envelope.method}`,
        });
    }
  }

  async openEvents(input: {
    readonly userId: UserId;
    readonly appId: AppId;
    readonly sessionId: AuthSessionId;
    readonly calledVersion?: number;
    readonly generation?: number;
    readonly kinds?: string;
    readonly signal: AbortSignal;
    readonly write: (chunk: string) => void;
    readonly end: () => void;
  }): Promise<void> {
    const plugin = await this.#active(
      input.userId,
      input.appId,
      input.calledVersion,
      input.generation,
    );
    const binding = {
      userId: input.userId,
      pluginId: input.appId,
      version: plugin.version,
      generation: plugin.activationGeneration,
    };
    const caller = await this.#homeTools.caller(binding);
    const requestedKinds = new Set((input.kinds ?? "*").split(","));
    const subscribed = (kind: AppBridgeEventKind) =>
      requestedKinds.has("*") || requestedKinds.has(kind);
    const all = caller?.grant.scope === "everything";
    const streams = this.#streams.get(input.appId) ?? new Set<AbortController>();
    if (streams.size >= maxConcurrentStreamsPerApp) {
      throw new OpensteerError({
        code: "resource_exhausted",
        reason: "app-stream-limit",
        message: "Too many open event streams for this app.",
        retryable: true,
      });
    }
    const streamController = new AbortController();
    streams.add(streamController);
    this.#streams.set(input.appId, streams);

    const pending = new Set<AppBridgeEventKind>();
    const scoped = {
      tasks: new Set<string>(),
      requests: new Set<string>(),
      tabs: new Set<string>(),
      automations: new Set<string>(),
    };
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const unsubs: (() => void)[] = [];
    let connectionChanged = false;
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      if (coalesceTimer) clearTimeout(coalesceTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const unsub of unsubs) unsub();
      unsubs.length = 0;
      streams.delete(streamController);
      if (streams.size === 0 && this.#streams.get(input.appId) === streams) {
        this.#streams.delete(input.appId);
      }
      if (!streamController.signal.aborted) streamController.abort();
      input.end();
    };

    const currentCaller = async () => {
      const current = await this.#homeTools.caller(binding);
      if (
        current?.connectionId === caller?.connectionId &&
        current?.grantRevision === caller?.grantRevision
      )
        return current;
      close();
      return undefined;
    };

    const flush = async () => {
      coalesceTimer = null;
      if (closed) return;
      const kinds = new Set(pending);
      pending.clear();
      const checkConnection = connectionChanged;
      connectionChanged = false;
      const changes = {
        tasks: [...scoped.tasks],
        requests: [...scoped.requests],
        tabs: [...scoped.tabs],
        automations: [...scoped.automations],
      };
      for (const ids of Object.values(scoped)) ids.clear();
      try {
        if (
          caller &&
          (checkConnection ||
            [...kinds].some((kind) => kind !== "kv") ||
            Object.values(changes).some((ids) => ids.length))
        ) {
          const active = await currentCaller();
          if (!active) return;
          if (checkConnection && subscribed("connections")) {
            const holder = await agentCommandScope(this.#store.database)(active);
            if (holder !== "gone" && connectionDirectoryScope(holder.execution) === "all")
              kinds.add("connections");
          }
          if (active.grant.scope === "selected") {
            // Check only the identities that changed. No event runs the Home list tools.
            const database = this.#store.database;
            const threadIds = [...new Set([...changes.tasks, ...changes.requests])];
            const [threads, tabs, automation] = await Promise.all([
              threadIds.length
                ? database
                    .selectFrom("threads")
                    .select("id")
                    .where("createdBy", "=", input.userId)
                    .where("originConnectionId", "=", active.connectionId)
                    .where("worker", "=", "native")
                    .where(
                      "id",
                      "in",
                      threadIds.map((id) => ThreadIdSchema.parse(id)),
                    )
                    .execute()
                : [],
              changes.tabs.length
                ? new TabStore(database).rows(
                    input.userId,
                    changes.tabs.map((id) => TabIdSchema.parse(id)),
                    true,
                  )
                : [],
              changes.automations.length
                ? database
                    .selectFrom("triggers")
                    .select("id")
                    .where("createdBy", "=", input.userId)
                    .where("originConnectionId", "=", active.connectionId)
                    .where(
                      "id",
                      "in",
                      changes.automations.map((id) => TriggerIdSchema.parse(id)),
                    )
                    .executeTakeFirst()
                : undefined,
            ]);
            if (threads.some(({ id }) => changes.tasks.includes(id))) kinds.add("tasks");
            if (threads.some(({ id }) => changes.requests.includes(id))) kinds.add("requests");
            if (tabs.length) {
              const mayRead = await tabReadAuthority(
                { kind: "connection", caller: active },
                database,
              );
              for (const tab of tabs) {
                if (await mayRead(tab)) {
                  kinds.add("tabs");
                  break;
                }
              }
            }
            if (automation) kinds.add("automations");
          }
        }
        if (closed || kinds.size === 0) return;
        input.write(
          `event: changed\ndata: ${JSON.stringify({ kinds: [...kinds], at: new Date(this.#now()).toISOString() })}\n\n`,
        );
      } catch {
        close();
      }
    };

    const schedule = () => {
      if (closed || coalesceTimer) return;
      coalesceTimer = setTimeout(() => void flush(), sseCoalesceMs);
      coalesceTimer.unref();
    };
    const emit = (kind: AppBridgeEventKind) => {
      if (!subscribed(kind)) return;
      pending.add(kind);
      schedule();
    };

    if (input.signal.aborted) {
      close();
      return;
    }
    const onAbort = () => close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    unsubs.push(() => input.signal.removeEventListener("abort", onAbort));

    // Abort immediately when this app's grant/version is revoked or the owner's session logs out.
    unsubs.push(
      this.#onRevoked((revokedAppId) => {
        if (revokedAppId === input.appId) close();
      }),
    );
    unsubs.push(
      this.#realtime.onSessionClosed((closedSessionId) => {
        if (closedSessionId === input.sessionId) close();
      }),
    );

    // Per-app KV updates are always allowed on isolated owner origins.
    const kvListeners = this.#kvListeners.get(input.appId) ?? new Set<() => void>();
    const onKv = () => emit("kv");
    kvListeners.add(onKv);
    this.#kvListeners.set(input.appId, kvListeners);
    unsubs.push(() => {
      kvListeners.delete(onKv);
      if (kvListeners.size === 0 && this.#kvListeners.get(input.appId) === kvListeners) {
        this.#kvListeners.delete(input.appId);
      }
    });

    // The page's own plugin's data, like its KV, needs no connection.
    const unobserveData = this.#pluginData?.observe(input.appId, () => emit("plugin"));
    if (unobserveData) unsubs.push(unobserveData);

    if (caller) {
      const tasks = agentGrantAllowsTasks(caller.grant);
      const tabs = grantOffersTool(caller.grant, "tab_list", caller.accessMode);
      unsubs.push(
        this.#realtime.observeScopes(
          ["shell", "requests", "thread:*", "tab:*", "automation:*"],
          (scopes) => {
            if (all) {
              if (scopes.has("shell")) emit("tasks");
              if (scopes.has("requests")) emit("requests");
              return;
            }
            for (const scope of scopes) {
              const [type, id] = scope.split(":");
              if (!id) continue;
              if (type === "thread" && tasks) {
                if (subscribed("tasks") && scopes.has("shell")) scoped.tasks.add(id);
                if (subscribed("requests") && scopes.has("requests")) scoped.requests.add(id);
              }
              if (type === "tab" && tabs && subscribed("tabs")) scoped.tabs.add(id);
              if (type === "automation" && tasks && subscribed("automations"))
                scoped.automations.add(id);
            }
            if (Object.values(scoped).some((ids) => ids.size)) schedule();
          },
        ),
        this.#realtime.observeResources((kinds) => {
          if (all && (kinds.has("tab") || kinds.has("tab-layout"))) emit("tabs");
        }),
        this.#realtime.observe((notice) => {
          if (notice.type === "host.connections-changed") {
            connectionChanged = true;
            schedule();
          }
          if (notice.type === "host.plugins-changed") {
            const ids = new Set([...(notice.pluginIds ?? []), ...(notice.viewPluginIds ?? [])]);
            if (
              [...ids].some((pluginId) =>
                agentGrantAllows(
                  caller.grant,
                  {
                    kind: "plugin",
                    target: { kind: "installed", pluginId },
                  },
                  "read",
                ),
              )
            )
              emit("apps");
          }
          if (notice.type === "host.triggers-changed" && all) emit("automations");
        }, input.userId),
      );
    }

    try {
      input.write(": connected\n\n");
    } catch {
      close();
      return;
    }

    heartbeatTimer = setInterval(() => {
      if (closed) return;
      try {
        input.write(": heartbeat\n\n");
      } catch {
        close();
      }
    }, sseHeartbeatMs);
    heartbeatTimer.unref();
  }

  #notifyKv(appId: AppId): void {
    for (const listener of this.#kvListeners.get(appId) ?? []) listener();
  }
}

function unavailable() {
  return new OpensteerError({ code: "not_found", message: "That item is unavailable." });
}
