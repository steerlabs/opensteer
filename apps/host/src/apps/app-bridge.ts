import { createHash, randomUUID } from "node:crypto";
import {
  agentGrantAllowsTasks,
  AppIdSchema,
  AppKvKeySchema,
  IconNameSchema,
  OpensteerError,
  RelativeThreadFolderSchema,
  TabIdSchema,
  TabKindSchema,
  ThreadFolderSchema,
  ThreadIdSchema,
  normalizeThreadFolder,
  type AppId,
  type AuthSessionId,
  type Message,
  type Request,
  type RunId,
  type Tab,
  type Thread,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  PluginRegistryStore,
  connectionRequests,
  requestFromRow,
  withDatabaseTransaction,
  type OpensteerStore,
} from "@opensteer/database";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import type { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import type { HostApiCommand } from "@opensteer/protocol";
import type { RealtimeHub } from "@opensteer/orchestration";
import {
  TabCommandResultSchema,
  TabOrganizeInputSchema,
  type HostToClientMessage,
} from "@opensteer/protocol";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import type { AppTheme } from "@opensteer/shared/appFrame";
import { z } from "zod";
import type { TabService } from "../tabs/tab-service.js";
import type { TriggerService } from "../triggers/trigger-service.js";
import type { AppService } from "./app-service.js";

export type AppBridgeEventKind = "tasks" | "tabs" | "requests" | "apps" | "automations" | "kv";
type WithoutKey<T> = T extends unknown ? Omit<T, "idempotencyKey"> : never;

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
  readonly apps: Pick<
    AppService,
    "list" | "kvGet" | "kvList" | "kvSet" | "kvDelete" | "onBridgeRevoked"
  >;
  readonly store: Pick<
    OpensteerStore,
    "listThreadsForOwner" | "readTask" | "threadMessagePageForOwner"
  > & {
    readonly database: OpensteerStore["database"];
  };
  readonly agentTools: Pick<
    OpensteerMcpService,
    "pluginCaller" | "listInternalTools" | "callInternalTool" | "callInternalToolResult"
  >;
  readonly tabs: Pick<TabService, "list">;
  readonly triggers: Pick<TriggerService, "list">;
  readonly realtime: Pick<
    RealtimeHub,
    "observe" | "observeScopes" | "observeResources" | "onSessionClosed"
  >;
  readonly activeRunIdForThread?: (threadId: ThreadId) => Promise<RunId | null>;
  readonly now?: () => number;
}

const readRateLimitPerMinute = 120;
const writeRateLimitPerMinute = 30;
const rateWindowMs = 60_000;
const maxConcurrentRpcsPerApp = 8;
const maxConcurrentStreamsPerApp = 16;
const sseCoalesceMs = 100;
const sseHeartbeatMs = 25_000;

const rpcEnvelopeSchema = z.strictObject({
  method: z.string().min(1).max(64),
  params: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const tasksListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(200).optional(),
  includeDone: z.boolean().optional(),
  query: z.string().max(200).optional(),
  folder: ThreadFolderSchema.optional(),
});

const tasksGetParamsSchema = z.strictObject({
  taskId: ThreadIdSchema,
  limit: z.number().int().min(1).max(100).optional(),
});

const tasksCreateParamsSchema = z.strictObject({
  message: z.string().trim().min(1).max(32_768),
  title: z.string().trim().min(1).max(240).optional(),
  // Security invariant: programmatic app task creation stays inside Agent home.
  folder: RelativeThreadFolderSchema.optional(),
});

const tasksSendParamsSchema = z.strictObject({
  taskId: ThreadIdSchema,
  text: z.string().trim().min(1).max(32_768),
});

const tasksUpdateParamsSchema = z
  .strictObject({
    taskId: ThreadIdSchema,
    title: z.string().trim().min(1).max(240).optional(),
    done: z.boolean().optional(),
    icon: IconNameSchema.nullable().optional(),
  })
  .refine(
    (value) => value.title !== undefined || value.done !== undefined || value.icon !== undefined,
    { message: "Specify at least one field to update (title, done, or icon)." },
  );

const tasksInterruptParamsSchema = z.strictObject({
  taskId: ThreadIdSchema,
});

const requestsListParamsSchema = z.strictObject({
  status: z.enum(["pending"]).optional(),
  taskId: ThreadIdSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const tabsListParamsSchema = z.strictObject({
  kind: TabKindSchema.optional(),
});

const safeHttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !parsed.username &&
        !parsed.password
      );
    } catch {
      return false;
    }
  }, "URL must be a valid http:// or https:// address without credentials.");

const tabsOpenParamsSchema = z.strictObject({
  target: z.union([
    z.strictObject({ kind: z.literal("app"), appId: AppIdSchema }),
    z.strictObject({ kind: z.literal("url"), url: safeHttpUrlSchema }),
  ]),
});

const tabsCloseParamsSchema = z.strictObject({
  tabIds: z.array(TabIdSchema).min(1).max(20),
});

const appsListParamsSchema = z.strictObject({
  query: z.string().max(200).optional(),
});

const automationsListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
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

const methodMetadata: Readonly<Record<string, { write: boolean }>> = {
  "tools.list": { write: false },
  "tools.call": { write: true },
  "kv.get": { write: false },
  "kv.list": { write: false },
  "kv.set": { write: true },
  "kv.delete": { write: true },
  "tasks.list": { write: false },
  "tasks.get": { write: false },
  "requests.list": { write: false },
  "tabs.list": { write: false },
  "apps.list": { write: false },
  "automations.list": { write: false },
  "tasks.create": { write: true },
  "tasks.send": { write: true },
  "tasks.update": { write: true },
  "tasks.interrupt": { write: true },
  "tabs.open": { write: true },
  "tabs.close": { write: true },
  "tabs.organize": { write: true },
};

function summarizeTask(thread: Thread) {
  return {
    id: thread.id,
    title: thread.title,
    status: thread.status,
    done: thread.doneAt !== null,
    accessMode: thread.accessMode,
    folder: thread.folder ?? null,
    icon: thread.icon ?? null,
    color: thread.color ?? "slate",
    pendingRequestCount: thread.pendingRequests,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

function messageText(message: Message): string {
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === "text" && part.text.trim()) chunks.push(part.text);
  }
  return chunks.join("\n").trim();
}

function summarizeMessage(message: Message) {
  return {
    id: message.id,
    role: message.author.kind === "human" ? "user" : message.author.kind,
    text: messageText(message),
    createdAt: message.createdAt,
  };
}

function summarizeRequestTitle(request: Request): string {
  const presentation = request.presentation as {
    readonly title?: string;
    readonly question?: string;
    readonly prompt?: string;
    readonly summary?: string;
  };
  return (
    presentation.title ??
    presentation.question ??
    presentation.prompt ??
    presentation.summary ??
    request.kind
  );
}

function summarizeTab(tab: Tab) {
  return {
    tabId: tab.tabId,
    kind: tab.kind,
    title: tab.title,
    ...(tab.url ? { url: tab.url } : {}),
    ...(tab.appId ? { appId: tab.appId } : {}),
    groupId: tab.groupId ?? null,
  };
}

function parseOrBadRequest<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new OpensteerError({
      code: "bad_request",
      message: parsed.error.issues[0]?.message ?? "Invalid app API request.",
    });
  }
  return parsed.data;
}

function mapResourceKinds(kinds: ReadonlySet<PersonalResourceKind>): AppBridgeEventKind[] {
  const out: AppBridgeEventKind[] = [];
  if (kinds.has("tab") || kinds.has("tab-layout")) out.push("tabs");
  return out;
}

function mapRealtimeNotice(notice: HostToClientMessage): AppBridgeEventKind[] {
  if (notice.type === "host.apps.changed") return ["apps"];
  if (notice.type === "host.triggers-changed") return ["automations"];
  return [];
}

export class AppBridgeService {
  readonly #apps: AppBridgeServiceOptions["apps"];
  readonly #store: AppBridgeServiceOptions["store"];
  readonly #agentTools: AppBridgeServiceOptions["agentTools"];
  readonly #tabs: AppBridgeServiceOptions["tabs"];
  readonly #triggers: AppBridgeServiceOptions["triggers"];
  readonly #realtime: AppBridgeServiceOptions["realtime"];
  readonly #activeRunIdForThread: NonNullable<AppBridgeServiceOptions["activeRunIdForThread"]>;
  readonly #now: () => number;

  readonly #readHits = new Map<string, number[]>();
  readonly #writeHits = new Map<string, number[]>();
  readonly #inFlight = new Map<string, number>();
  readonly #streams = new Map<string, Set<AbortController>>();
  readonly #kvListeners = new Map<string, Set<() => void>>();

  constructor(options: AppBridgeServiceOptions) {
    this.#apps = options.apps;
    this.#store = options.store;
    this.#agentTools = options.agentTools;
    this.#tabs = options.tabs;
    this.#triggers = options.triggers;
    this.#realtime = options.realtime;
    this.#now = options.now ?? (() => Date.now());
    this.#activeRunIdForThread =
      options.activeRunIdForThread ??
      (async (threadId) => {
        const row = await options.store.database
          .selectFrom("runs")
          .select("id")
          .where("threadId", "=", threadId)
          .where("status", "in", ["queued", "starting", "running", "waiting"])
          .orderBy("createdAt", "desc")
          .executeTakeFirst();
        return row?.id ?? null;
      });
  }

  async info(
    userId: UserId,
    appId: AppId,
    theme: AppTheme,
    calledVersion?: number,
  ): Promise<AppBridgeInfo> {
    const plugin = await this.#active(userId, appId, calledVersion);
    return {
      available: true,
      appId,
      name: plugin.name,
      version: plugin.version,
      latestVersion: plugin.latestVersion,
      connectionAvailable: Boolean(await this.#caller(userId, appId, plugin.version)),
      theme,
    };
  }

  async #active(userId: UserId, appId: AppId, calledVersion?: number) {
    const plugin = await new PluginRegistryStore(this.#store.database).get(userId, appId);
    if (!plugin?.activeVersion) throw unavailable();
    if (calledVersion !== undefined && calledVersion !== plugin.activeVersion)
      throw new OpensteerError({
        code: "forbidden",
        reason: "app-version-changed",
        message: "This app version is no longer active. Reload the app.",
      });
    return { ...plugin, version: plugin.activeVersion };
  }

  async #caller(userId: UserId, appId: AppId, version: number) {
    const binding = await new AgentConnectionStore(this.#store.database).pluginBinding(
      userId,
      appId,
      version,
    );
    if (!binding) return undefined;
    return this.#agentTools.pluginCaller(userId, binding.id).catch((error: unknown) => {
      if (
        error instanceof OpensteerError &&
        (error.code === "forbidden" || error.code === "not_found")
      )
        return undefined;
      throw error;
    });
  }

  async rpc(
    userId: UserId,
    appId: AppId,
    body: unknown,
    options?: { readonly calledVersion?: number; readonly signal?: AbortSignal },
  ): Promise<unknown> {
    const envelope = parseOrBadRequest(rpcEnvelopeSchema, body);
    const meta = methodMetadata[envelope.method];
    if (!meta) {
      throw new OpensteerError({
        code: "bad_request",
        reason: "unknown-method",
        message: `Unknown app API method: ${envelope.method}`,
      });
    }
    this.#enforceRateLimit(appId, meta.write);
    const current = this.#inFlight.get(appId) ?? 0;
    if (current >= maxConcurrentRpcsPerApp) {
      throw new OpensteerError({
        code: "resource_exhausted",
        reason: "app-concurrency-limit",
        message: "Too many concurrent app API requests.",
        retryable: true,
      });
    }
    this.#inFlight.set(appId, current + 1);
    try {
      const plugin = await this.#active(userId, appId, options?.calledVersion);
      const caller = envelope.method.startsWith("kv.")
        ? undefined
        : await this.#caller(userId, appId, plugin.version);
      if (envelope.method === "tools.list" && !caller) return { tools: [] };
      if (!caller && !envelope.method.startsWith("kv.")) throw unavailable();
      return await this.#dispatch(
        userId,
        appId,
        envelope.method,
        envelope.params ?? {},
        envelope.idempotencyKey ?? randomUUID(),
        caller,
        options?.signal,
      );
    } finally {
      const remaining = (this.#inFlight.get(appId) ?? 1) - 1;
      if (remaining <= 0) this.#inFlight.delete(appId);
      else this.#inFlight.set(appId, remaining);
    }
  }

  async openEvents(input: {
    readonly userId: UserId;
    readonly appId: AppId;
    readonly sessionId: AuthSessionId;
    readonly calledVersion?: number;
    readonly signal: AbortSignal;
    readonly write: (chunk: string) => void;
    readonly end: () => void;
  }): Promise<void> {
    const plugin = await this.#active(input.userId, input.appId, input.calledVersion);
    const caller = await this.#caller(input.userId, input.appId, plugin.version);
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
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const unsubs: (() => void)[] = [];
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

    const flush = async () => {
      coalesceTimer = null;
      if (closed || pending.size === 0) return;
      const kinds = [...pending];
      pending.clear();
      try {
        if (
          caller &&
          (await this.#caller(input.userId, input.appId, plugin.version))?.connectionId !==
            caller.connectionId
        ) {
          close();
          return;
        }
        if (closed) return;
        input.write(
          `event: changed\ndata: ${JSON.stringify({ kinds, at: new Date(this.#now()).toISOString() })}\n\n`,
        );
      } catch {
        close();
      }
    };

    const emit = (kinds: readonly AppBridgeEventKind[]) => {
      if (closed || kinds.length === 0) return;
      for (const kind of kinds) pending.add(kind);
      if (!coalesceTimer) {
        coalesceTimer = setTimeout(() => void flush(), sseCoalesceMs);
        coalesceTimer.unref();
      }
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
      this.#apps.onBridgeRevoked((revokedAppId) => {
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
    const onKv = () => emit(["kv"]);
    kvListeners.add(onKv);
    this.#kvListeners.set(input.appId, kvListeners);
    unsubs.push(() => {
      kvListeners.delete(onKv);
      if (kvListeners.size === 0 && this.#kvListeners.get(input.appId) === kvListeners) {
        this.#kvListeners.delete(input.appId);
      }
    });

    if (caller) {
      // Broad notices are only a wake-up. Emit after this binding's own projection changes.
      const methods = {
        tasks: "tasks.list",
        requests: "requests.list",
        tabs: "tabs.list",
        apps: "apps.list",
        automations: "automations.list",
      } as const;
      const snapshots = new Map<AppBridgeEventKind, string>();
      const queued = new Set<AppBridgeEventKind>();
      let checking = false;
      const check = async () => {
        try {
          checking = true;
          while (queued.size > 0 && !closed) {
            const kinds = [...queued];
            queued.clear();
            const active = await this.#caller(input.userId, input.appId, plugin.version);
            if (!active || active.connectionId !== caller.connectionId) {
              close();
              return;
            }
            for (const kind of kinds) {
              if (kind === "kv") continue;
              const value = await this.#dispatch(
                input.userId,
                input.appId,
                methods[kind],
                {},
                "",
                active,
              ).catch((error: unknown) => {
                if (
                  error instanceof OpensteerError &&
                  (error.code === "not_found" || error.code === "forbidden")
                )
                  return null;
                throw error;
              });
              const snapshot = JSON.stringify(value);
              const prior = snapshots.get(kind);
              snapshots.set(kind, snapshot);
              if (prior !== undefined && snapshot !== prior) emit([kind]);
            }
          }
        } catch {
          close();
        } finally {
          checking = false;
        }
      };
      const wake = (kinds: readonly AppBridgeEventKind[]) => {
        if (closed) return;
        for (const kind of kinds) queued.add(kind);
        if (!checking) void check();
      };
      unsubs.push(
        this.#realtime.observeScopes(["shell", "deployment"], () => wake(["tasks", "requests"])),
        this.#realtime.observeResources((kinds) => wake(mapResourceKinds(kinds))),
        this.#realtime.observe((notice) =>
          wake(
            notice.type === "host.connections-changed"
              ? ["tasks", "tabs", "requests", "apps", "automations"]
              : mapRealtimeNotice(notice),
          ),
        ),
      );
      wake(["tasks", "requests", "tabs", "apps", "automations"]);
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

  #enforceRateLimit(appId: AppId, isWrite: boolean): void {
    const now = this.#now();
    const map = isWrite ? this.#writeHits : this.#readHits;
    const limit = isWrite ? writeRateLimitPerMinute : readRateLimitPerMinute;
    const cutoff = now - rateWindowMs;
    const timestamps = (map.get(appId) ?? []).filter((ts) => ts > cutoff);
    if (timestamps.length >= limit) {
      map.set(appId, timestamps);
      throw new OpensteerError({
        code: "resource_exhausted",
        reason: isWrite ? "app-write-rate-limit" : "app-read-rate-limit",
        message: "Too many app API requests. Slow down and try again shortly.",
        retryable: true,
      });
    }
    timestamps.push(now);
    map.set(appId, timestamps);
  }

  async #dispatch(
    userId: UserId,
    appId: AppId,
    method: string,
    rawParams: Record<string, unknown>,
    idempotencyKey: string,
    caller?: ConnectionCaller,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const resolveCaller = () => {
      if (!caller) throw unavailable();
      return this.#agentTools.pluginCaller(userId, caller.connectionId);
    };
    const tool = (name: string, args: unknown, key = idempotencyKey) =>
      this.#agentTools.callInternalTool(caller!, resolveCaller, name, args, {
        operationKey: key,
        ...(signal ? { signal } : {}),
      });
    const command = async (command: WithoutKey<HostApiCommand>, suffix = command.type) =>
      tool(
        "opensteer_command",
        {
          command: {
            ...command,
            idempotencyKey: createHash("sha256")
              .update(JSON.stringify([caller?.connectionId, idempotencyKey, suffix]))
              .digest("hex"),
          },
        },
        suffix + ":" + idempotencyKey,
      );
    const readTask = async (taskId: ThreadId) => {
      if (!caller || !agentGrantAllowsTasks(caller.grant)) throw unavailable();
      const thread = await this.#store.readTask({ kind: "connection" }, taskId, userId, {
        ...(caller.grant.scope === "selected" ? { lineageConnectionId: caller.connectionId } : {}),
        connectionAuthority: {
          kind: "connection",
          userId,
          connectionId: caller.connectionId,
          accessMode: caller.accessMode,
        },
      });
      if (!thread?.listed) throw unavailable();
      return thread;
    };
    switch (method) {
      case "kv.get": {
        const { key } = parseOrBadRequest(kvGetParamsSchema, rawParams);
        return { entry: await this.#apps.kvGet(userId, appId, key) };
      }
      case "kv.list": {
        const { prefix } = parseOrBadRequest(kvListParamsSchema, rawParams);
        return { entries: await this.#apps.kvList(userId, appId, prefix) };
      }
      case "kv.set": {
        const { key, value } = parseOrBadRequest(kvSetParamsSchema, rawParams);
        const entry = await this.#apps.kvSet(userId, appId, key, value);
        this.#notifyKv(appId);
        return { entry };
      }
      case "kv.delete": {
        const { key } = parseOrBadRequest(kvDeleteParamsSchema, rawParams);
        const deleted = await this.#apps.kvDelete(userId, appId, key);
        if (deleted) this.#notifyKv(appId);
        return { deleted };
      }
      case "tools.list": {
        parseOrBadRequest(z.strictObject({}), rawParams);
        return { tools: await this.#agentTools.listInternalTools(caller!) };
      }
      case "tools.call": {
        const { name, input } = parseOrBadRequest(
          z.strictObject({
            name: z.string().min(1).max(128),
            input: z.record(z.string(), z.unknown()),
          }),
          rawParams,
        );
        return this.#agentTools.callInternalToolResult(caller!, resolveCaller, name, input, {
          operationKey: idempotencyKey,
          ...(signal ? { signal } : {}),
        });
      }
      case "tasks.list": {
        const {
          limit = 50,
          includeDone,
          query,
          folder,
        } = parseOrBadRequest(tasksListParamsSchema, rawParams);
        const normalizedFolder = folder ? normalizeThreadFolder(folder) : null;
        if (!caller || !agentGrantAllowsTasks(caller.grant)) throw unavailable();
        const threads = await this.#store.listThreadsForOwner(userId, limit, {
          authority: {
            kind: "connection",
            userId,
            connectionId: caller.connectionId,
            accessMode: caller.accessMode,
          },
          ...(includeDone ? {} : { openOnly: true }),
          ...(query ? { query } : {}),
          ...(normalizedFolder ? { folder: normalizedFolder } : {}),
        });
        return { tasks: threads.map(summarizeTask) };
      }
      case "tasks.get": {
        const { taskId, limit = 50 } = parseOrBadRequest(tasksGetParamsSchema, rawParams);
        const thread = await readTask(taskId);
        const page = await this.#store.threadMessagePageForOwner({
          threadId: taskId,
          ownerId: userId,
          maxItems: limit,
        });
        if (!page) throw unavailable();
        return { task: summarizeTask(thread), messages: page.messages.map(summarizeMessage) };
      }
      case "requests.list": {
        const { taskId, limit = 50 } = parseOrBadRequest(requestsListParamsSchema, rawParams);
        if (!caller || !agentGrantAllowsTasks(caller.grant)) throw unavailable();
        if (taskId) await readTask(taskId);
        const requests = await withDatabaseTransaction(this.#store.database, async (tx) =>
          (
            await connectionRequests(tx, {
              kind: "connection",
              userId,
              connectionId: caller.connectionId,
              accessMode: caller.accessMode,
            })
          )
            .where("status", "=", "pending")
            .$if(taskId !== undefined, (query) => query.where("originatingThreadId", "=", taskId!))
            .orderBy("createdAt", "desc")
            .orderBy("id", "desc")
            .limit(limit)
            .execute(),
        );
        return {
          requests: requests.map((row) => {
            const request = requestFromRow(row);
            return {
              id: request.id,
              threadId: request.originatingThreadId,
              kind: request.kind,
              status: request.status,
              title: summarizeRequestTitle(request),
              createdAt: request.createdAt,
            };
          }),
        };
      }
      case "tabs.list": {
        const { kind } = parseOrBadRequest(tabsListParamsSchema, rawParams);
        const { tabs, groups } = await this.#tabs.list(
          { kind: "connection", caller: caller! },
          kind ? { kind } : {},
        );
        return { tabs: tabs.map(summarizeTab), groups };
      }
      case "apps.list": {
        const { query } = parseOrBadRequest(appsListParamsSchema, rawParams);
        const listed = await this.#apps.list({ kind: "connection", caller: caller! }, query);
        return {
          apps: listed.map(({ appId, name, kind, state, version }) => ({
            appId,
            name,
            kind,
            state,
            version,
          })),
        };
      }
      case "automations.list": {
        const { limit = 50 } = parseOrBadRequest(automationsListParamsSchema, rawParams);
        if (!caller || !agentGrantAllowsTasks(caller.grant)) throw unavailable();
        const listed = await this.#triggers.list(userId, {
          reader: { kind: "connection" },
          limit,
          ...(caller.grant.scope === "selected" ? { originConnectionId: caller.connectionId } : {}),
        });
        return {
          automations: listed.map(
            ({ id, name, kind, status, anchorThreadId, createdAt, updatedAt }) => ({
              id,
              name,
              kind,
              status,
              anchorThreadId,
              createdAt,
              updatedAt,
            }),
          ),
        };
      }
      case "tasks.create": {
        const { message, title, folder } = parseOrBadRequest(tasksCreateParamsSchema, rawParams);
        const created = await tool("opensteer_task_create", {
          message,
          ...(title ? { title } : {}),
          ...(folder ? { folder } : {}),
        });
        const taskId = z.object({ threadId: ThreadIdSchema }).safeParse(created).data?.threadId;
        return taskId ? { task: summarizeTask(await readTask(taskId)) } : created;
      }
      case "tasks.send": {
        const { taskId, text } = parseOrBadRequest(tasksSendParamsSchema, rawParams);
        const thread = await readTask(taskId);
        if (thread.accessMode !== "approval-required")
          throw new OpensteerError({
            code: "forbidden",
            reason: "task-requires-person-send",
            message: "This task needs the person to send the message.",
            next: "Use window.opensteer.ui.draftMessage({ taskId, text }) to prefill Opensteer's composer.",
          });
        const sent = await command({
          type: "thread.sendMessage",
          threadId: taskId,
          delivery: "queue",
          content: [{ type: "text", text }],
        });
        return typeof sent !== "string" && sent.status === "done" ? { accepted: true } : sent;
      }
      case "tasks.update": {
        const { taskId, title, done, icon } = parseOrBadRequest(tasksUpdateParamsSchema, rawParams);
        await readTask(taskId);
        const updates = [
          ...(title === undefined
            ? []
            : [{ type: "thread.rename", threadId: taskId, title } as const]),
          ...(done === undefined
            ? []
            : [{ type: "thread.done.set", threadId: taskId, done } as const]),
          ...(icon === undefined
            ? []
            : [{ type: "thread.icon.set", threadId: taskId, icon } as const]),
        ];
        for (const update of updates) {
          const result = await command(update);
          if (typeof result === "string" || result.status !== "done") return result;
        }
        return { task: summarizeTask(await readTask(taskId)) };
      }
      case "tasks.interrupt": {
        const { taskId } = parseOrBadRequest(tasksInterruptParamsSchema, rawParams);
        await readTask(taskId);
        const runId = await this.#activeRunIdForThread(taskId);
        if (!runId) return { interrupted: false };
        const result = await command({ type: "run.interrupt", threadId: taskId, runId });
        return typeof result !== "string" && result.status === "done"
          ? { interrupted: true }
          : result;
      }
      case "tabs.open": {
        const { target } = parseOrBadRequest(tabsOpenParamsSchema, rawParams);
        const reply = await command({
          type: "tab.open",
          target:
            target.kind === "app"
              ? { kind: "app", appId: target.appId }
              : { kind: "page", url: target.url, guest: true },
        });
        const result = parseTabCommandReply(reply);
        return result?.type === "tab.open" ? { tab: summarizeTab(result.tab) } : reply;
      }
      case "tabs.close": {
        const { tabIds } = parseOrBadRequest(tabsCloseParamsSchema, rawParams);
        const reply = await command({ type: "tab.close", tabIds: [...tabIds] });
        const result = parseTabCommandReply(reply);
        return result?.type === "tab.close" ? { closed: result.closed.length } : reply;
      }
      case "tabs.organize": {
        const parsed = parseOrBadRequest(TabOrganizeInputSchema, rawParams);
        const reply = await command({ type: "tab.organize", ...parsed });
        const result = parseTabCommandReply(reply);
        return result?.type === "tab.organize"
          ? {
              tabs: result.tabs.map(summarizeTab),
              groups: result.layout.items.flatMap((item) =>
                item.kind === "group" ? [item.group] : [],
              ),
            }
          : reply;
      }
      default:
        throw unavailable();
    }
  }
}

function parseTabCommandReply(reply: unknown) {
  return z.object({ status: z.literal("done"), result: TabCommandResultSchema }).safeParse(reply)
    .data?.result;
}

function unavailable() {
  return new OpensteerError({ code: "not_found", message: "That item is unavailable." });
}
