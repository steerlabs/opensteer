import { randomUUID } from "node:crypto";
import {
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
  catalogDefaultCandidate,
  catalogDefaultModelSelection,
  excludedBackgroundAccounts,
  type AppId,
  type AuthSessionId,
  type EnvironmentId,
  type HarnessInstanceId,
  type Message,
  type ModelSelection,
  type PendingRequest,
  type RunId,
  type Tab,
  type Thread,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { personTaskReader, type OpensteerStore } from "@opensteer/database";
import type { CommandService, RealtimeHub, RunnerRegistry } from "@opensteer/orchestration";
import { TabOrganizeInputSchema, type HostToClientMessage } from "@opensteer/protocol";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import type { AppTheme } from "@opensteer/shared/appFrame";
import { z } from "zod";
import type { TabService } from "../tabs/tab-service.js";
import type { ThreadService } from "../threads/thread-service.js";
import type { TriggerService } from "../triggers/trigger-service.js";
import { appConnectionReads, type AppConnectionReads } from "./app-connections.js";
import type { AppService } from "./app-service.js";

export type AppBridgeEventKind =
  "tasks" | "tabs" | "requests" | "apps" | "automations" | "connections" | "kv";

export interface AppBridgeInfo {
  readonly available: true;
  readonly appId: AppId;
  readonly name: string;
  readonly version: number;
  readonly latestVersion: number;
  readonly access: "none" | "read" | "read-write";
  readonly approvedVersion: number | null;
  readonly stale: boolean;
  readonly theme: AppTheme;
}

export interface AppBridgeServiceOptions {
  readonly apps: Pick<
    AppService,
    "checkApiAccess" | "list" | "kvGet" | "kvList" | "kvSet" | "kvDelete" | "onBridgeRevoked"
  >;
  readonly store: Pick<
    OpensteerStore,
    | "listThreadsForOwner"
    | "getThreadForOwner"
    | "threadMessagePageForOwner"
    | "listEnvironmentsForUser"
    | "listHarnessInstances"
    | "listHarnessCatalogs"
    | "getHarnessCatalog"
    | "getAgentHomeSettings"
  > & {
    readonly database?: OpensteerStore["database"];
    readonly requests: Pick<OpensteerStore["requests"], "waitingOnUserPage">;
  };
  readonly threads: Pick<ThreadService, "create" | "sendMessage" | "interrupt">;
  readonly commands: Pick<CommandService, "renameThread" | "setThreadDone" | "setThreadIcon">;
  readonly tabs: Pick<TabService, "list" | "open" | "close" | "organize">;
  readonly triggers: Pick<TriggerService, "list">;
  readonly realtime: Pick<
    RealtimeHub,
    "observe" | "observeScopes" | "observeResources" | "onSessionClosed"
  >;
  readonly runners?: Pick<RunnerRegistry, "isAvailable" | "canRunHarness">;
  /** The owner's connected agents as apps read them; built on `store.database` when absent. */
  readonly connections?: AppConnectionReads;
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

const connectionsListParamsSchema = z.strictObject({});

const connectionsActivityParamsSchema = z.strictObject({
  connectionId: z.string().min(1).max(255),
  before: z.string().min(1).max(200).optional(),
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

type MethodTier = "none" | "read" | "read-write";

const methodMetadata: Readonly<Record<string, { tier: MethodTier; write: boolean }>> = {
  "kv.get": { tier: "none", write: false },
  "kv.list": { tier: "none", write: false },
  "kv.set": { tier: "none", write: true },
  "kv.delete": { tier: "none", write: true },
  "tasks.list": { tier: "read", write: false },
  "tasks.get": { tier: "read", write: false },
  "requests.list": { tier: "read", write: false },
  "connections.list": { tier: "read", write: false },
  "connections.activity": { tier: "read", write: false },
  "tabs.list": { tier: "read", write: false },
  "apps.list": { tier: "read", write: false },
  "automations.list": { tier: "read", write: false },
  "tasks.create": { tier: "read-write", write: true },
  "tasks.send": { tier: "read-write", write: true },
  "tasks.update": { tier: "read-write", write: true },
  "tasks.interrupt": { tier: "read-write", write: true },
  "tabs.open": { tier: "read-write", write: true },
  "tabs.close": { tier: "read-write", write: true },
  "tabs.organize": { tier: "read-write", write: true },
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

function summarizeRequestTitle(request: PendingRequest): string {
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
  // A connection was approved, changed or ended; or one of its operations started or stopped
  // running. Both are what Settings' connected agents list rereads on.
  if (notice.type === "host.connections-changed" || notice.type === "host.agent-working-in")
    return ["connections"];
  return [];
}

function taskNotFound(): OpensteerError {
  return new OpensteerError({ code: "not_found", message: "Task not found." });
}

export class AppBridgeService {
  readonly #apps: AppBridgeServiceOptions["apps"];
  readonly #store: AppBridgeServiceOptions["store"];
  readonly #threads: AppBridgeServiceOptions["threads"];
  readonly #commands: AppBridgeServiceOptions["commands"];
  readonly #tabs: AppBridgeServiceOptions["tabs"];
  readonly #triggers: AppBridgeServiceOptions["triggers"];
  readonly #realtime: AppBridgeServiceOptions["realtime"];
  readonly #runners: AppBridgeServiceOptions["runners"];
  readonly #connections: AppConnectionReads | null;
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
    this.#threads = options.threads;
    this.#commands = options.commands;
    this.#tabs = options.tabs;
    this.#triggers = options.triggers;
    this.#realtime = options.realtime;
    this.#runners = options.runners;
    this.#connections =
      options.connections ??
      (options.store.database ? appConnectionReads(options.store.database) : null);
    this.#now = options.now ?? (() => Date.now());
    this.#activeRunIdForThread =
      options.activeRunIdForThread ??
      (async (threadId) => {
        if (!options.store.database) return null;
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
    const status = await this.#apps.checkApiAccess(userId, appId);
    const versionMismatch = calledVersion !== undefined && calledVersion !== status.version;
    return {
      available: true,
      appId: status.appId,
      name: status.name,
      version: status.version,
      latestVersion: status.latestVersion,
      access: versionMismatch ? "none" : status.access,
      approvedVersion: status.approvedVersion,
      stale: versionMismatch || status.stale,
      theme,
    };
  }

  async rpc(
    userId: UserId,
    appId: AppId,
    body: unknown,
    options?: { readonly calledVersion?: number },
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
      // Check access OUTSIDE any task/tab transaction so apps and threads locks never overlap.
      const status = await this.#apps.checkApiAccess(userId, appId);
      if (options?.calledVersion !== undefined && options.calledVersion !== status.version) {
        throw new OpensteerError({
          code: "forbidden",
          reason: "app-version-changed",
          message: "This app version is no longer active. Reload the app.",
        });
      }
      if (meta.tier === "read" && status.access === "none") {
        throw new OpensteerError({
          code: "forbidden",
          reason: status.stale ? "app-api-approval-stale" : "app-api-not-granted",
          message: status.stale
            ? "This version of the app has not been approved for Opensteer API access yet."
            : "Opensteer API access is off for this app.",
        });
      }
      if (meta.tier === "read-write" && status.access !== "read-write") {
        throw new OpensteerError({
          code: "forbidden",
          reason: status.stale ? "app-api-approval-stale" : "app-api-read-write-required",
          message: status.stale
            ? "This version of the app needs Read & work approval before making changes."
            : "This action requires Read & work API access for this app.",
        });
      }
      const params = envelope.params ?? {};
      const key = envelope.idempotencyKey ?? randomUUID();
      return await this.#dispatch(userId, appId, envelope.method, params, key);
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
    const status = await this.#apps.checkApiAccess(input.userId, input.appId);
    if (input.calledVersion !== undefined && input.calledVersion !== status.version) {
      throw new OpensteerError({
        code: "forbidden",
        reason: "app-version-changed",
        message: "This app version is no longer active. Reload the app.",
      });
    }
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

    const flush = () => {
      coalesceTimer = null;
      if (closed || pending.size === 0) return;
      const kinds = [...pending];
      pending.clear();
      try {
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
        coalesceTimer = setTimeout(flush, sseCoalesceMs);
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

    // Only subscribe to Host-wide data invalidations when API access is granted (prevents timing side-channels).
    if (status.access !== "none") {
      unsubs.push(
        // A connected agent's operation is admitted and settled through its session's task, so
        // its activity changes with the same wake as tasks and requests.
        this.#realtime.observeScopes(["shell", "deployment"], () => {
          emit(["tasks", "requests", "connections"]);
        }),
      );
      unsubs.push(
        this.#realtime.observeResources((kinds) => {
          emit(mapResourceKinds(kinds));
        }),
      );
      unsubs.push(
        this.#realtime.observe((notice) => {
          emit(mapRealtimeNotice(notice));
        }),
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

  /**
   * A task as an app may see it: one of the owner's listed tasks, never a connected agent's
   * session task (`nativeOnly`), which reads exactly as a task that does not exist.
   */
  async #task(userId: UserId, taskId: ThreadId): Promise<Thread> {
    const thread = await this.#store.getThreadForOwner(taskId, userId, undefined, true);
    if (!thread || !thread.listed) throw taskNotFound();
    return thread;
  }

  #connectionReads(): AppConnectionReads {
    if (!this.#connections)
      throw new OpensteerError({
        code: "internal",
        message: "Connected agents aren’t available in this Opensteer.",
      });
    return this.#connections;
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

  async #resolveDefaultPlacement(
    userId: UserId,
    options?: { readonly requireHome?: boolean },
  ): Promise<{
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly modelSelection: ModelSelection;
  }> {
    const [environments, { settings }] = await Promise.all([
      this.#store.listEnvironmentsForUser(userId, 50),
      this.#store.getAgentHomeSettings(userId),
    ]);
    const eligible = environments.filter(
      (env) =>
        env.agentsOn !== false &&
        (!options?.requireHome || env.kind === "main" || env.kind === undefined),
    );
    const ordered = [...eligible].sort((left, right) => {
      const leftHome = left.kind === "main" ? 0 : 1;
      const rightHome = right.kind === "main" ? 0 : 1;
      if (leftHome !== rightHome) return leftHome - rightHome;
      const leftAvailable = this.#runners ? (this.#runners.isAvailable(left.id) ? 0 : 1) : 0;
      const rightAvailable = this.#runners ? (this.#runners.isAvailable(right.id) ? 0 : 1) : 0;
      return leftAvailable - rightAvailable;
    });
    const excluded = excludedBackgroundAccounts(settings);
    for (const env of ordered) {
      const [harnesses, catalogs] = await Promise.all([
        this.#store.listHarnessInstances({ environmentIds: [env.id] }),
        this.#store.listHarnessCatalogs([env.id]),
      ]);
      const chosen = catalogDefaultCandidate({
        accounts: harnesses.map((harness) => ({
          harnessInstanceId: harness.id,
          isDefault: harness.isDefault,
          sourceId: harness.sourceId,
          enabled: harness.enabled,
          removed: harness.removedAt !== null,
          available: this.#runners
            ? this.#runners.isAvailable(env.id) &&
              this.#runners.canRunHarness(env.id, harness.driverKind)
            : true,
          catalog:
            catalogs.find((record) => record.harnessInstanceId === harness.id)?.catalog ?? null,
        })),
        excludedAccounts: excluded,
        canRun: () => ({ ok: true }),
      });
      if (chosen) {
        return {
          environmentId: env.id,
          harnessInstanceId: chosen.account.harnessInstanceId,
          modelSelection: chosen.modelSelection,
        };
      }
      const fallbackHarness =
        harnesses.find((harness) => harness.enabled && !harness.removedAt && harness.isDefault) ??
        harnesses.find((harness) => harness.enabled && !harness.removedAt);
      if (fallbackHarness) {
        const modelSelection = catalogDefaultModelSelection(
          await this.#store.getHarnessCatalog(env.id, fallbackHarness.id),
        );
        if (modelSelection) {
          return {
            environmentId: env.id,
            harnessInstanceId: fallbackHarness.id,
            modelSelection,
          };
        }
      }
    }
    throw new OpensteerError({
      code: "conflict",
      reason: "no-default-engine",
      message: "No connected AI engine is ready to start a new task.",
    });
  }

  async #dispatch(
    userId: UserId,
    appId: AppId,
    method: string,
    rawParams: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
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
      case "tasks.list": {
        const {
          limit = 50,
          includeDone = false,
          query,
          folder,
        } = parseOrBadRequest(tasksListParamsSchema, rawParams);
        const needle = query?.trim().toLowerCase();
        const normalizedFolder = folder ? normalizeThreadFolder(folder) : null;
        const threads = await this.#store.listThreadsForOwner(userId, 500, { nativeOnly: true });
        const filtered = threads
          .filter((thread) => thread.listed)
          .filter((thread) => includeDone || thread.doneAt === null)
          .filter((thread) => !needle || thread.title.toLowerCase().includes(needle))
          .filter(
            (thread) =>
              !normalizedFolder ||
              (thread.folder ? normalizeThreadFolder(thread.folder) === normalizedFolder : false),
          )
          .slice(0, limit);
        return { tasks: filtered.map(summarizeTask) };
      }
      case "tasks.get": {
        const { taskId, limit = 50 } = parseOrBadRequest(tasksGetParamsSchema, rawParams);
        const thread = await this.#task(userId, taskId);
        const page = await this.#store.threadMessagePageForOwner({
          threadId: taskId,
          ownerId: userId,
          maxItems: limit,
        });
        if (!page) throw taskNotFound();
        return {
          task: summarizeTask(thread),
          messages: page.messages.map(summarizeMessage),
        };
      }
      case "requests.list": {
        const { taskId, limit = 50 } = parseOrBadRequest(requestsListParamsSchema, rawParams);
        const page = await this.#store.requests.waitingOnUserPage({ userId, limit });
        // A connected agent's direct ask names the connection that asked, never its session's
        // hidden task; only the owner's own tasks are named by id.
        const sessionIds = page.requests.flatMap(({ request }) =>
          request.originatingAgentSessionId ? [request.originatingAgentSessionId] : [],
        );
        const sessionConnections =
          sessionIds.length && this.#connections
            ? await this.#connections.connectionsOfSessions(userId, sessionIds)
            : new Map<string, string>();
        const summaries = page.requests.map((item) => {
          const sessionId = item.request.originatingAgentSessionId;
          const connectionId = sessionId ? sessionConnections.get(sessionId) : undefined;
          return {
            matches: (id: ThreadId) =>
              !sessionId &&
              (item.request.originatingThreadId === id || item.presentation?.threadId === id),
            summary: {
              id: item.request.id,
              threadId: sessionId
                ? null
                : (item.presentation?.threadId ?? item.request.originatingThreadId),
              ...(connectionId ? { connectionId } : {}),
              kind: item.request.kind,
              status: item.request.status,
              title: summarizeRequestTitle(item.request),
              createdAt: item.request.createdAt,
            },
          };
        });
        return {
          requests: summaries
            .filter(({ matches }) => !taskId || matches(taskId))
            .map(({ summary }) => summary),
        };
      }
      case "connections.list": {
        parseOrBadRequest(connectionsListParamsSchema, rawParams);
        return { connections: await this.#connectionReads().list(userId) };
      }
      case "connections.activity": {
        const { connectionId, before } = parseOrBadRequest(
          connectionsActivityParamsSchema,
          rawParams,
        );
        return await this.#connectionReads().activity(userId, connectionId, before);
      }
      case "tabs.list": {
        const { kind } = parseOrBadRequest(tabsListParamsSchema, rawParams);
        const listed = await this.#tabs.list(
          { kind: "person", ownerId: userId },
          kind ? { kind } : {},
        );
        return {
          tabs: listed.tabs.map(summarizeTab),
          groups: listed.groups,
        };
      }
      case "apps.list": {
        const { query } = parseOrBadRequest(appsListParamsSchema, rawParams);
        const listed = await this.#apps.list({ kind: "person", ownerId: userId }, query);
        // Never expose share-link access entries or host folder paths to apps.
        return {
          apps: listed.map((item) => ({
            appId: item.appId,
            name: item.name,
            kind: item.kind,
            state: item.state,
            version: item.version,
          })),
        };
      }
      case "automations.list": {
        const { limit = 50 } = parseOrBadRequest(automationsListParamsSchema, rawParams);
        const listed = await this.#triggers.list(userId, { reader: personTaskReader, limit });
        // Strip webhook route secrets and scripts; return safe metadata only.
        return {
          automations: listed.map((item) => ({
            id: item.id,
            name: item.name,
            kind: item.kind,
            status: item.status,
            anchorThreadId: item.anchorThreadId,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          })),
        };
      }
      case "tasks.create": {
        const { message, title, folder } = parseOrBadRequest(tasksCreateParamsSchema, rawParams);
        const normalizedFolder = folder ? normalizeThreadFolder(folder) : null;
        const placement = await this.#resolveDefaultPlacement(userId, {
          requireHome: Boolean(normalizedFolder),
        });
        const initialTitle =
          title ?? (message.split(/\r?\n/u, 1)[0]?.trim().slice(0, 240) || "New task");
        // Security invariant: apps can NEVER create full-access or auto tasks.
        const created = await this.#threads.create(
          { kind: "person", userId },
          {
            type: "thread.create",
            environmentId: placement.environmentId,
            harnessInstanceId: placement.harnessInstanceId,
            modelSelection: placement.modelSelection,
            accessMode: "approval-required",
            ...(normalizedFolder ? { folder: normalizedFolder } : {}),
            title: initialTitle,
            ...(title ? {} : { generateTitle: true as const }),
            idempotencyKey: `app-bridge:${appId}:create:${idempotencyKey}`,
          },
        );
        await this.#threads.sendMessage(
          { kind: "person", userId },
          {
            type: "thread.sendMessage",
            threadId: created.thread.id,
            content: [{ type: "text", text: message }],
            delivery: "queue",
            idempotencyKey: `app-bridge:${appId}:create-msg:${idempotencyKey}`,
          },
        );
        return { task: summarizeTask(created.thread) };
      }
      case "tasks.send": {
        const { taskId, text } = parseOrBadRequest(tasksSendParamsSchema, rawParams);
        const thread = await this.#task(userId, taskId);
        // Security invariant: prevent prompt injection into higher-privilege tasks.
        if (thread.accessMode !== "approval-required") {
          throw new OpensteerError({
            code: "forbidden",
            reason: "task-requires-person-send",
            message:
              "Apps can only send directly to approval-required tasks. Ask the person to review and send this message.",
            next: "Use window.opensteer.ui.draftMessage({ taskId, text }) to prefill Opensteer's composer.",
          });
        }
        await this.#threads.sendMessage(
          { kind: "person", userId },
          {
            type: "thread.sendMessage",
            threadId: thread.id,
            content: [{ type: "text", text }],
            delivery: "queue",
            idempotencyKey: `app-bridge:${appId}:send:${idempotencyKey}`,
          },
          undefined,
          { requireAccessMode: "approval-required", requireListed: true },
        );
        return { accepted: true };
      }
      case "tasks.update": {
        const { taskId, title, done, icon } = parseOrBadRequest(tasksUpdateParamsSchema, rawParams);
        let thread = await this.#task(userId, taskId);
        if (title !== undefined) {
          thread = (
            await this.#commands.renameThread({
              threadId: taskId,
              title,
              requestedBy: userId,
              idempotencyKey: `app-bridge:${appId}:rename:${idempotencyKey}`,
            })
          ).thread;
        }
        if (done !== undefined) {
          thread = (
            await this.#commands.setThreadDone({
              threadId: taskId,
              done,
              requestedBy: userId,
              idempotencyKey: `app-bridge:${appId}:done:${idempotencyKey}`,
            })
          ).thread;
        }
        if (icon !== undefined) {
          thread = (
            await this.#commands.setThreadIcon({
              threadId: taskId,
              icon,
              requestedBy: userId,
              idempotencyKey: `app-bridge:${appId}:icon:${idempotencyKey}`,
            })
          ).thread;
        }
        return { task: summarizeTask(thread) };
      }
      case "tasks.interrupt": {
        const { taskId } = parseOrBadRequest(tasksInterruptParamsSchema, rawParams);
        await this.#task(userId, taskId);
        const runId = await this.#activeRunIdForThread(taskId);
        if (!runId) return { interrupted: false };
        await this.#threads.interrupt(
          { kind: "person", userId },
          {
            type: "run.interrupt",
            threadId: taskId,
            runId,
            idempotencyKey: `app-bridge:${appId}:interrupt:${idempotencyKey}`,
          },
        );
        return { interrupted: true };
      }
      case "tabs.open": {
        const { target } = parseOrBadRequest(tabsOpenParamsSchema, rawParams);
        const tabTarget =
          target.kind === "app"
            ? ({ kind: "app", appId: target.appId } as const)
            : ({ kind: "page", url: target.url, guest: true } as const);
        const { tab } = await this.#tabs.open(
          { kind: "person", ownerId: userId },
          tabTarget,
          `app-bridge:${appId}:tab-open:${idempotencyKey}`,
        );
        return { tab: summarizeTab(tab) };
      }
      case "tabs.close": {
        const { tabIds } = parseOrBadRequest(tabsCloseParamsSchema, rawParams);
        const result = await this.#tabs.close(
          { kind: "person", ownerId: userId },
          [...tabIds],
          `app-bridge:${appId}:tab-close:${idempotencyKey}`,
        );
        return { closed: result.closed.length };
      }
      case "tabs.organize": {
        const parsed = parseOrBadRequest(TabOrganizeInputSchema, rawParams);
        const result = await this.#tabs.organize(
          { kind: "person", ownerId: userId },
          parsed,
          `app-bridge:${appId}:tab-organize:${idempotencyKey}`,
        );
        return {
          tabs: result.tabs.map(summarizeTab),
          groups: result.groups,
        };
      }
      default:
        throw new OpensteerError({
          code: "bad_request",
          reason: "unknown-method",
          message: `Unknown app API method: ${method}`,
        });
    }
  }
}
