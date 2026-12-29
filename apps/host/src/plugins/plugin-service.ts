import { hiddenTargetMessage } from "@opensteer/core";
import { deviceDispatch } from "./device-dispatch.js";
import type { PersonalCommit } from "@opensteer/database/personal-mutation";
import {
  pluginEngineEntry,
  pluginEngineUnavailableReason,
  windowsEngineTemp,
} from "./engine-resources.js";
import { firstToGoUnderMemoryPressure, memoryKills } from "./memory-pressure.js";
import { PluginSkillCache } from "./plugin-skill-cache.js";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash, hkdfSync, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { stopProcessGroup } from "@opensteer/shared/processGroup";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  engineActiveVersions,
  engineDemand,
  engineInventoryEmpty,
  enginePluginIcons,
  type EngineInventory,
} from "./engine-storage.js";
import { pluginIconSources } from "./plugin-icons.js";
import type { homePluginIcons } from "./plugin-icon-reader.js";
import {
  engineProcessGroupGone,
  engineProcessMachineId,
  engineProcessNamespace,
  superviseEngine,
  type EngineProcess,
} from "./engine-process.js";
import {
  EngineMessageSchema,
  HostMessageSchema,
  operations,
  callbackOperations,
  PluginServiceError,
  PluginExecutionRefused,
  PluginBrokerError,
  checkPluginOutputSize,
  parseIpcMessage,
  jsonBytes,
  interactionBytes,
  noCompanyInEngine,
  pluginResultTooLarge,
  type EngineCompany,
  type PluginBrokerOperation,
  type PluginBrokerInput,
  type PluginBrokerOutput,
  type PluginOAuthConfiguration,
  type EngineInit,
  type PluginOperation,
  type PluginInput,
  type PluginOutput,
  type PluginCaller,
  type PluginAuthorization,
  type PluginAuthorizationResult,
  type PluginExecution,
  type PluginHostProvider,
  type HostToolResult,
  type HomeCallInput,
  type HomeCallResult,
  type PluginJson,
} from "./engine-protocol.js";
export { PluginServiceError } from "./engine-protocol.js";
export type {
  PluginCaller,
  PluginExecution,
  PluginHostProvider,
  PluginConsent,
  PluginJson,
} from "./engine-protocol.js";

/** Ask the person a form question for the provider call in flight, through its own execution. */
export type PluginElicit = (
  request: Record<string, PluginJson>,
  signal: AbortSignal,
) => Promise<PluginAnswer>;
export type PluginAnswer = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, PluginJson> | undefined;
};
const changesTools: ReadonlySet<PluginOperation> = new Set([
  "install",
  "activate",
  "linkAccount",
  "unlinkAccount",
  "removeAccount",
  "completeOAuth",
]);
export interface PluginServiceOptions {
  readonly restorePending?: () => boolean;
  readonly databaseUrl: string;
  readonly releaseVersion?: string | undefined;
  /** V8's old space for the engine in MiB (OPENSTEER_PLUGIN_ENGINE_OLD_SPACE_MB); 1,024 unset. */
  readonly engineOldSpaceMb?: number;
  readonly dataDirectory: string;
  readonly owner: string;
  readonly credentialKey: Uint8Array;
  readonly origin: string;
  readonly webhookOrigin?: () => Promise<string | undefined>;
  readonly agentWorkStopped?: () => boolean;
  /** What the company has in force now, for the engine. Absent: there is no company. */
  readonly company?: () => Promise<EngineCompany>;
  /** The plugins that may run nothing now for the company, so that nothing of theirs is due. */
  readonly refusedPlugins?: () => Promise<readonly string[]>;
  readonly bridge?: string;
  readonly processEntry?: URL;
  readonly processSupervisorPath?: string;
  readonly npmRegistry?: string;
  readonly selfOrigin?: { origin: string; address: string };
  readonly limits?: Partial<EngineInit["limits"]>;
  /** Quiet time after which an engine with nothing to do is stopped. Default five minutes. */
  readonly idleMs?: number;
  readonly authorize?: (
    input: PluginAuthorization,
    signal: AbortSignal,
  ) => Promise<PluginAuthorizationResult>;
  readonly providers?: (caller: PluginCaller, signal: AbortSignal) => Promise<PluginHostProvider[]>;
  readonly providerCall?: (
    input: z.infer<typeof callbackOperations.providerCall.input>,
    signal: AbortSignal,
    elicit: PluginElicit,
  ) => Promise<HostToolResult>;
  /** `ctx.opensteer` from a plugin invocation, stamped by the engine (`PluginHomeCalls`). */
  readonly homeCall?: (input: HomeCallInput, signal: AbortSignal) => Promise<HomeCallResult>;
  /** `ctx.opensteer.changed()`: the plugin's data changed. */
  readonly dataChanged?: (plugin: string) => Promise<void>;
  /** A version, a link or a sign-in changed: a plugin's tools may be other ones now. */
  readonly toolsChanged?: () => void;
  readonly toolsDropped?: (plugin: string, at: number) => Promise<void>;
  readonly oauthConfiguration?: (linked: boolean) => Promise<PluginOAuthConfiguration>;
  readonly oauthBroker?: <K extends PluginBrokerOperation>(
    operation: K,
    input: PluginBrokerInput<K>,
    signal: AbortSignal,
  ) => Promise<PluginBrokerOutput<K>>;
  readonly onResourcesChanged?: (
    categories: import("@opensteer/protocol").PluginResourceCategory[],
  ) => void;
  /** The Home's commit notices from an engine transaction that committed. */
  readonly onHomeCommitted?: (commits: readonly PersonalCommit[]) => void;
  readonly onExecution?: (execution: PluginExecution) => void;
  readonly purgeAccountData?: (
    plugins: readonly { id: string; namespace: string }[],
  ) => Promise<void>;
  readonly scrubRemovedWorkspacePlugin?: (plugin: string) => Promise<void>;
  readonly schedules?: {
    readonly admit: (
      input: z.infer<typeof callbackOperations.scheduleAdmit.input>,
      process?: EngineProcess,
    ) => Promise<z.infer<typeof callbackOperations.scheduleAdmit.output>>;
    readonly decided: (
      runs: z.infer<typeof callbackOperations.scheduleDecided.input>["runs"],
    ) => Promise<string[]>;
    readonly settled: (
      input: z.infer<typeof callbackOperations.scheduleSettled.input>,
    ) => Promise<void>;
  };
  /** A startup phase; with `detail`, a failure the engine could not say in its typed error. */
  readonly onDiagnostic?: (phase: string, detail?: string) => void;
  readonly onState?: (state: PluginServiceState) => void;
}
export type PluginServiceState = {
  /** `idle`: not running; the next request or due background work starts it. */
  status: "stopped" | "idle" | "starting" | "ready" | "restarting" | "unavailable";
  generation: number;
  pid?: number;
  startupMs?: number;
  reason?: string;
  unavailable?: { code: "unsupported-system" | "missing-runtime"; minimumMacOS?: string };
};
const idleCheckMs = 60_000;
/** Saved background work due sooner than this keeps the engine running. */
const keepForMs = 120_000;
/** A stopped engine starts this long before its next saved background work is due. */
const wakeLeadMs = 15_000;
const liveExecution = new Set(["running", "waiting", "answered"]);
// Agent programs run in the engine process. An explicit heap bound stops a runaway one at 1 GiB
// instead of V8's machine-sized default, or at what a Cloud Computer's Home sized for the
// container the engine shares with the Host (home_limits), so V8 collects before the kernel kills.
const engineFlags = (oldSpaceMb = 1024) => [
  `--max-old-space-size=${oldSpaceMb}`,
  "--max-semi-space-size=16",
];

// Node needs the cache before linking the engine's static imports. Keep it outside
// the transferable plugins directory and private to this Home and installed release.
async function engineEnvironment(options: PluginServiceOptions, env = process.env) {
  if (!options.releaseVersion || env.NODE_DISABLE_COMPILE_CACHE === "1") return env;
  const release = createHash("sha256").update(options.releaseVersion).digest("hex");
  const cache = join(options.dataDirectory, `plugin-engine-cache-${release}`);
  try {
    await ensurePrivateDirectory(cache);
    return { ...env, NODE_COMPILE_CACHE: cache };
  } catch {
    // The cache is disposable. Node also ignores unreadable or invalid entries.
    return { ...env, NODE_COMPILE_CACHE: undefined };
  }
}

type BeforeSend = (engine: EngineProcess | null) => Promise<void>;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}

/** Host-owned Promise boundary. Its callbacks are the only route back to Host authority and tools. */
export class PluginService {
  readonly skillCache: PluginSkillCache;
  readonly #config: Omit<EngineInit, "company">;
  readonly #devices: ReturnType<typeof deviceDispatch>;
  readonly #options: PluginServiceOptions;
  readonly #pending = new Map<string, Pending>();
  readonly #callbacks = new Map<string, AbortController>();
  readonly #executionCallbacks = new Map<string, Set<Promise<void>>>();
  readonly #executionChildren = new Map<string, number>();
  readonly #engineCallbacks = new Map<string, Map<Promise<void>, string | undefined>>();
  #namespace: Promise<string | null> | undefined;
  #machineId: Promise<string | null> | undefined;
  #engine: EngineProcess | null = null;
  readonly #drainedExecutions = new EventEmitter();
  readonly #elicits = new Map<
    string,
    { resolve(value: PluginAnswer): void; reject(error: Error): void }
  >();
  readonly #pulls = new Map<
    string,
    {
      resolve(value: {
        done: boolean;
        chunk?: string | undefined;
        error?: string | undefined;
      }): void;
      reject(error: Error): void;
    }
  >();
  readonly #executions = new Map<string, PluginExecution>();
  #child: ChildProcess | undefined;
  #supervisor: ReturnType<typeof superviseEngine> | undefined;
  #state: PluginServiceState = { status: "stopped", generation: 0 };
  #closed = false;
  #starting: Promise<void> | undefined;
  #resourceCheck: Promise<void> | undefined;
  #resourcesReady = false;
  #resourceAbort = new AbortController();
  #restart: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  #healthySince: number | undefined;
  #cleaning: Promise<void> = Promise.resolve();
  #changed = Promise.withResolvers<void>();
  #idleCheck: ReturnType<typeof setInterval> | undefined;
  #wakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** How often it looked, while the engine rests, for work that is due. */
  #looks = 0;
  #idleStop: { child: ChildProcess; dueInMs: number | null } | undefined;
  #stopping: Promise<void> | undefined;
  #readIcons: Promise<ReturnType<typeof homePluginIcons>> | undefined;
  #streams = 0;
  #activity = 0;
  #lastActivity = Date.now();
  readonly #idleMs: number;
  constructor(options: PluginServiceOptions) {
    this.#options = options;
    this.skillCache = new PluginSkillCache(
      options.dataDirectory,
      options.databaseUrl,
      options.owner,
    );
    this.#idleMs = options.idleMs ?? 300_000;
    const source = import.meta.url.endsWith(".ts");
    this.#config = {
      databaseUrl: options.databaseUrl,
      directory: join(options.dataDirectory, "plugins"),
      owner: options.owner,
      secret: Buffer.from(
        hkdfSync("sha256", options.credentialKey, "", "opensteer/plugin-engine/credentials/v1", 32),
      ).toString("hex"),
      origin: options.origin,
      bridge:
        options.bridge ??
        fileURLToPath(
          new URL(
            source
              ? "../../node_modules/.cache/plugin-engine-bridge.json"
              : "./plugin-engine-bridge.json",
            import.meta.url,
          ),
        ),
      limits: {
        timeoutMs: 300_000,
        maxToolCalls: 100,
        interactionTtlMs: 24 * 60 * 60_000,
        ...options.limits,
      },
      ...(options.npmRegistry === undefined ? {} : { npmRegistry: options.npmRegistry }),
      ...(options.selfOrigin === undefined ? {} : { selfOrigin: options.selfOrigin }),
    };
    this.#devices = deviceDispatch(options, this.#config.limits);
  }
  webhookOrigin(): Promise<string | undefined> {
    return this.#options.webhookOrigin?.() ?? Promise.resolve(undefined);
  }
  state(): PluginServiceState {
    return { ...this.#state };
  }
  /** Resolves once any exited engine process group has finished being cleaned up. */
  waitForCleanup(): Promise<void> {
    return this.#cleaning;
  }
  #set(state: PluginServiceState) {
    this.#state = state;
    this.#options.onState?.(this.state());
    const changed = this.#changed;
    this.#changed = Promise.withResolvers<void>();
    changed.resolve();
  }
  #touch() {
    this.#activity += 1;
    this.#lastActivity = Date.now();
  }
  /**
   * Begin supervising. The engine process runs only while there is work: a request starts it,
   * saved background work starts it when due, and it stops after `idleMs` with nothing to do.
   */
  async start(): Promise<void> {
    if (this.#closed) throw new PluginServiceError("unavailable", "Plugin service is closed");
    await this.#checkResources();
    if (this.#closed || this.#state.status === "unavailable") return;
    this.#idleCheck ??= setInterval(() => {
      if (this.#state.status === "ready") void this.stopIfIdle().catch(() => {});
    }, idleCheckMs).unref();
    await this.#wake();
  }
  #checkResources(): Promise<void> {
    return (this.#resourceCheck ??= pluginEngineUnavailableReason(
      undefined,
      undefined,
      undefined,
      this.#resourceAbort.signal,
    ).then((reason) => {
      if (this.#closed) return;
      if (reason) {
        const { detail, ...unavailable } = reason;
        this.#set({
          status: "unavailable",
          generation: this.#state.generation,
          reason: detail,
          unavailable,
        });
      } else this.#resourcesReady = true;
    }));
  }
  #launchOnce(): Promise<void> {
    if (this.#state.status === "ready" && this.#child) return Promise.resolve();
    this.#starting ??= this.#launch().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }
  async #demand() {
    return engineDemand(this.#options.databaseUrl, await this.#options.refusedPlugins?.());
  }
  async #wake() {
    const stopped = () =>
      !this.#closed &&
      !this.#starting &&
      (this.#state.status === "stopped" || this.#state.status === "idle");
    if (!stopped()) return;
    const look = (this.#looks += 1);
    // Unreadable engine tables start the engine, which owns and migrates them.
    const demand = await this.#demand().catch(() => ({
      busy: true,
      dueInMs: null,
    }));
    // A look begun since knows more: this one may be from before the company let work go on.
    if (look !== this.#looks || !stopped()) return;
    if (demand.busy || (demand.dueInMs !== null && demand.dueInMs < keepForMs))
      return this.#launchOnce();
    if (this.#state.status === "stopped")
      this.#set({ status: "idle", generation: this.#state.generation });
    this.#armWake(demand.dueInMs);
  }
  #armWake(dueInMs: number | null) {
    if (this.#wakeTimer) clearTimeout(this.#wakeTimer);
    this.#wakeTimer =
      dueInMs === null
        ? undefined
        : setTimeout(
            () => void this.#wake().catch(() => {}),
            Math.min(Math.max(dueInMs - wakeLeadMs, 0), 3_600_000),
          ).unref();
  }
  #quiet() {
    if (this.#pending.size > 0 || this.#callbacks.size > 0 || this.#streams > 0) return false;
    for (const execution of this.#executions.values())
      if (liveExecution.has(execution.state)) return false;
    return Date.now() - this.#lastActivity >= this.#idleMs;
  }
  /**
   * Stop the engine process when nothing needs it: no request, callback or page stream in flight,
   * no execution running or waiting on the person (paused programs live only in the process), no
   * open workflow or claimed scheduled run, and no saved background work due within two minutes.
   * Resolves true when the engine is not running afterwards.
   */
  async stopIfIdle(): Promise<boolean> {
    const child = this.#child;
    if (this.#state.status === "idle" || this.#state.status === "stopped") return true;
    if (!child || this.#state.status !== "ready" || this.#stopping || !this.#quiet()) return false;
    const activity = this.#activity;
    const demand = await this.#demand().catch(() => undefined);
    if (!demand || demand.busy || (demand.dueInMs !== null && demand.dueInMs < keepForMs))
      return false;
    if (
      activity !== this.#activity ||
      child !== this.#child ||
      this.#stopping ||
      this.#closed ||
      !this.#quiet()
    )
      return false;
    this.#idleStop = { child, dueInMs: demand.dueInMs };
    const stopping = this.#stopChild(child)
      .then(() => this.#cleaning)
      .finally(() => {
        this.#stopping = undefined;
      });
    this.#stopping = stopping;
    await stopping;
    return true;
  }
  async #stopChild(child: ChildProcess) {
    const supervisor = this.#supervisor;
    if (child.exitCode !== null || child.signalCode !== null) return supervisor?.closed;
    const exited =
      supervisor?.closed ?? new Promise<void>((resolve) => child.once("exit", () => resolve()));
    this.#send(child, { type: "stop" });
    try {
      await withTimeout(exited, 10_000, {
        timeoutError: () => new Error("Plugin engine did not stop gracefully"),
      });
    } catch {
      if (supervisor) await supervisor.force();
      else if (child.pid) await this.#cleanupTree(child.pid);
      await exited;
    }
  }
  /** The ready engine for a request, starting it first when it is idle. */
  async #ready(signal?: AbortSignal): Promise<ChildProcess> {
    while (true) {
      signal?.throwIfAborted();
      if (this.#stopping) {
        await this.#stopping;
        continue;
      }
      const child = this.#child;
      if (this.#state.status === "ready" && child) return child;
      if (this.#closed) throw new PluginServiceError("unavailable", "Plugin service is closed");
      if (this.#state.status === "unavailable")
        throw new PluginServiceError(
          "unavailable",
          this.#state.reason ?? "Plugin engine is unavailable",
        );
      const waiting = !this.#resourcesReady
        ? this.#checkResources()
        : this.#state.status === "restarting"
          ? this.#changed.promise
          : this.#launchOnce();
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        waiting.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
      });
    }
  }
  async #launch() {
    // A page request can start the engine even before supervision starts.
    if (this.#options.restorePending?.())
      throw new PluginServiceError("unavailable", "Resume this restored Home to start plugins.");
    await this.#cleaning;
    const [namespace, machineId, company] = await Promise.all([
      (this.#namespace ??= engineProcessNamespace()),
      (this.#machineId ??= engineProcessMachineId()),
      this.#company(),
    ]);
    if (this.#closed) return;
    if (this.#wakeTimer) clearTimeout(this.#wakeTimer);
    const generation = this.#state.generation + 1;
    this.#set({ status: "starting", generation });
    const entry = this.#options.processEntry ?? pluginEngineEntry(import.meta.url);
    const execArgv = [
      ...engineFlags(this.#options.engineOldSpaceMb),
      ...(entry.pathname.endsWith(".ts") ? ["--import", "tsx"] : []),
    ];
    // Standalone custom entries and macOS keep the existing fork contract.
    const path =
      this.#options.processSupervisorPath ??
      (!this.#options.processEntry && (process.platform === "win32" || process.platform === "linux")
        ? process.env[processSupervisorExecutableVariable]
        : undefined);
    const temp =
      process.platform === "win32" && path
        ? await windowsEngineTemp(this.#config.directory)
        : undefined;
    const env = await engineEnvironment(this.#options, temp?.env);
    if (this.#closed) return temp?.remove();
    const supervisor = path ? superviseEngine(path, entry, execArgv, env) : undefined;
    const child =
      supervisor?.child ??
      fork(entry, [], {
        env,
        execArgv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "json",
      });
    const killsBefore = memoryKills();
    this.#child = child;
    this.#supervisor = supervisor;
    const launchId = randomUUID();
    const callbacks = new Map<Promise<void>, string | undefined>();
    let ready = false;
    let abandoned = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    child.on("message", (raw: unknown) => {
      if (this.#child !== child) return;
      const parsed = EngineMessageSchema.safeParse(raw);
      if (!parsed.success) {
        abandoned = true;
        if (supervisor) void supervisor.force();
        else child.kill("SIGTERM");
        rejectReady(new PluginServiceError("invalid", "Plugin engine sent an invalid message"));
        return;
      }
      const message = parsed.data;
      if (message.type === "resourcesChanged") {
        this.#options.onResourcesChanged?.(message.categories);
      } else if (message.type === "homeCommitted") {
        // Reactions are the Home's own, written by its stores in the engine's transaction.
        this.#options.onHomeCommitted?.(message.commits as readonly PersonalCommit[]);
      } else if (message.type === "diagnostic") {
        this.#options.onDiagnostic?.(message.phase, message.detail);
      } else if (message.type === "ready") {
        ready = true;
        this.#healthySince = Date.now();
        this.#touch();
        this.#set({ status: "ready", generation, pid: message.pid, startupMs: message.startupMs });
        resolveReady();
        // A refresh that failed before is repaired now.
        void this.reconcileSkills().catch(() => {});
      } else if (message.type === "fatal") {
        rejectReady(
          new PluginServiceError(message.error.code, message.error.message, message.error.tag),
        );
      } else if (message.type === "streamChunk") {
        this.#pulls.get(message.id)?.resolve(message);
        this.#pulls.delete(message.id);
      } else if (message.type === "execution") {
        const execution = message.execution;
        if (execution.drained) {
          void this.#drainCallbacks(execution.id).then(() => this.#report(execution));
        } else this.#report(execution);
      } else if (message.type === "callback") {
        const execution = z.object({ execution: z.string() }).safeParse(message.input)
          .data?.execution;
        const pending = this.#callback(child, message);
        this.#engineCallbacks.set(launchId, callbacks);
        callbacks.set(pending, execution);
        void pending
          .finally(() => {
            callbacks.delete(pending);
            if (!callbacks.size) this.#engineCallbacks.delete(launchId);
          })
          .catch(() => {});
        if (execution) {
          const callbacks = this.#executionCallbacks.get(execution) ?? new Set<Promise<void>>();
          this.#executionCallbacks.set(execution, callbacks);
          callbacks.add(pending);
          void pending
            .finally(() => {
              callbacks.delete(pending);
              if (callbacks.size === 0) this.#executionCallbacks.delete(execution);
            })
            .catch(() => {});
        }
      } else if (message.type === "callbackCancel") {
        this.#callbacks.get(message.id)?.abort();
      } else if (message.type === "elicitResult" || message.type === "elicitError") {
        const pending = this.#elicits.get(message.id);
        this.#elicits.delete(message.id);
        if (message.type === "elicitResult") pending?.resolve(message.response);
        else pending?.reject(new PluginServiceError(message.error.code, message.error.message));
      } else {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        pending.cleanup();
        if (message.type === "error")
          pending.reject(
            message.beforeExecution
              ? new PluginExecutionRefused(
                  message.error.code,
                  message.error.message,
                  message.error.tag,
                )
              : new PluginServiceError(
                  message.error.code,
                  message.error.message,
                  message.error.tag,
                ),
          );
        else pending.resolve(message.result);
      }
    });
    child.once("error", (error) => rejectReady(error));
    // "close" follows the last control record, even if the wrapper exited first.
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      // Any SIGKILL ends the automatic relaunch (below). It is said as a memory kill only on the
      // kernel's own record of one, made while this engine ran; either way what earlier calls
      // did stays unknown.
      const killed = !abandoned && (signal === "SIGKILL" || supervisor?.killed());
      const killsAfter =
        killed && !this.#closed && this.#idleStop?.child !== child ? memoryKills() : undefined;
      const outOfMemory =
        killsBefore !== undefined && killsAfter !== undefined && killsAfter > killsBefore;
      const killedReason = outOfMemory
        ? "The plugin engine ran out of memory and was killed before it replied."
        : "The plugin engine was killed before it replied.";
      const error = new PluginServiceError(
        "interrupted",
        killed
          ? `${killedReason} Earlier calls may have taken effect. Check current state before repeating them.`
          : "Plugin engine stopped; earlier calls may have taken effect. Check current state before repeating them.",
        killed ? "engine-killed" : undefined,
      );
      rejectReady(killed && !ready ? new PluginServiceError("unavailable", killedReason) : error);
      this.#child = undefined;
      this.#supervisor = undefined;
      this.#engine = null;
      for (const pending of this.#pending.values()) {
        pending.cleanup();
        pending.reject(error);
      }
      this.#pending.clear();
      for (const pull of this.#pulls.values()) pull.reject(error);
      this.#pulls.clear();
      for (const callback of this.#callbacks.values()) callback.abort();
      for (const elicit of this.#elicits.values()) elicit.reject(error);
      this.#elicits.clear();
      for (const execution of this.#executions.values())
        if (["running", "waiting", "answered"].includes(execution.state))
          this.#report({
            ...execution,
            state: "interrupted",
            interaction: null,
            reason: error.message,
          });
      const pid = child.pid;
      if (supervisor && !supervisor.drained(code)) {
        const reason =
          "The plugin engine supervisor could not confirm that its process tree stopped.";
        this.#cleaning = Promise.reject(new PluginServiceError("unavailable", reason));
        void this.#cleaning.catch(() => {});
        this.#set({ status: "unavailable", generation, reason });
        return;
      }
      this.#cleaning =
        !supervisor && pid !== undefined ? this.#cleanupTree(pid) : Promise.resolve();
      if (temp)
        this.#cleaning = temp
          .remove()
          .catch(() => this.#options.onDiagnostic?.("engine-temp-cleanup-failed"));
      if (this.#closed) return;
      const healthy =
        ready && this.#healthySince !== undefined && Date.now() - this.#healthySince >= 60_000;
      if (this.#idleStop?.child === child) {
        const { dueInMs } = this.#idleStop;
        this.#idleStop = undefined;
        if (healthy) this.#failures = 0;
        this.#set({ status: "idle", generation });
        this.#armWake(dueInMs);
        return;
      }
      // A SIGKILL may be an OOM kill. With no proof of headroom, another fork
      // can put the whole Home back under the same pressure.
      if (killed) {
        this.#set({
          status: "unavailable",
          generation,
          reason: outOfMemory
            ? "The plugin engine ran out of memory and was killed."
            : "The plugin engine was killed.",
        });
        return;
      }
      this.#failures = healthy ? 1 : this.#failures + 1;
      if (this.#failures >= 3) {
        this.#set({
          status: "unavailable",
          generation,
          reason: "Plugin engine repeatedly stopped",
        });
        return;
      }
      this.#set({
        status: "restarting",
        generation,
        reason: ready ? error.message : "Plugin engine could not start",
      });
      this.#restart = setTimeout(
        () => {
          this.#restart = undefined;
          void this.#launchOnce().catch(() => {});
        },
        250 * 2 ** (this.#failures - 1),
      );
    };
    child.once(supervisor ? "close" : "exit", ended);
    const initialize = (pid: number | undefined, tree?: string) => {
      if (child !== this.#child || this.#closed) return;
      // Apply memory policy and record the engine's process group, never the wrapper's.
      firstToGoUnderMemoryPressure(pid);
      // A call needs to know its engine also when Windows could not say which one it is; then
      // that engine is never proven gone.
      const place = namespace ?? (process.platform === "win32" ? "unknown" : null);
      this.#engine =
        place && pid
          ? {
              namespace: place,
              pid,
              launchId,
              ...(machineId ? { machineId } : {}),
              ...(tree ? { tree } : {}),
            }
          : null;
      this.#send(child, {
        type: "init",
        config: {
          ...this.#config,
          ...(this.#engine ? { process: this.#engine } : {}),
          ...(this.#options.agentWorkStopped
            ? { agentWorkStopped: this.#options.agentWorkStopped() }
            : {}),
          company,
        },
      });
    };
    if (supervisor)
      void supervisor.target.then(({ pid, tree }) => initialize(pid, tree)).catch(rejectReady);
    else initialize(child.pid);
    try {
      await withTimeout(started, 30_000, {
        timeoutError: () =>
          new PluginServiceError("unavailable", "Plugin engine readiness timed out"),
      });
    } catch (error) {
      abandoned = true;
      if (supervisor) await supervisor.force();
      else {
        child.kill("SIGTERM");
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
          await this.#cleanupTree(child.pid);
      }
      throw error;
    }
  }
  async #cleanupTree(pid: number) {
    if (process.platform !== "win32") await stopProcessGroup(pid, { graceMs: 250 });
    else {
      const { execFile } = await import("node:child_process");
      await new Promise<void>((resolve) =>
        execFile("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () =>
          resolve(),
        ),
      );
    }
  }
  #report(execution: PluginExecution) {
    if (liveExecution.has(execution.state)) this.#executions.set(execution.id, execution);
    else this.#executions.delete(execution.id);
    this.#options.onExecution?.(execution);
    if (execution.drained) this.#drainedExecutions.emit(execution.id, execution);
  }
  async #drainCallbacks(id: string): Promise<void> {
    await Promise.allSettled(this.#executionCallbacks.get(id) ?? []);
  }
  /** The engine process serving plugins now, if one runs. */
  currentEngine(): EngineProcess | null {
    return this.#engine;
  }
  async executionContactLost(id: string, engine: EngineProcess): Promise<boolean> {
    if (engine.launchId === this.#engine?.launchId) return false;
    const [namespace, machineId] = await Promise.all([
      (this.#namespace ??= engineProcessNamespace()),
      (this.#machineId ??= engineProcessMachineId()),
    ]);
    if (!(await engineProcessGroupGone(engine, namespace, machineId))) return false;
    // Unscoped callbacks from this engine can also be in the middle of work for this call.
    const callbacks = this.#engineCallbacks.get(engine.launchId);
    return (
      !callbacks || ![...callbacks.values()].some((execution) => !execution || execution === id)
    );
  }
  async stopExecution(
    id: string,
    context: PluginCaller,
    submitting: boolean,
    scheduledProcess?: EngineProcess,
  ): Promise<PluginExecution | undefined> {
    if (this.#devices.owns(id)) {
      const timeout = AbortSignal.timeout(3000);
      return this.cancel({ execution: id }, context, timeout).catch((error: unknown) => {
        if (timeout.aborted) return undefined;
        throw error;
      });
    }
    const generation =
      scheduledProcess && scheduledProcess.launchId === this.#engine?.launchId
        ? this.#state.generation
        : this.#executionChildren.get(id);
    if (generation === undefined) {
      if (submitting)
        return { id, caller: context.caller, state: "cancelled", interaction: null, drained: true };
      return;
    }
    const child = this.#child;
    if (!child || this.#state.status !== "ready" || generation !== this.#state.generation) return;
    const receipt = Promise.withResolvers<PluginExecution>();
    const confirmed = (result: PluginExecution) =>
      child === this.#child &&
      result.id === id &&
      result.caller === context.caller &&
      result.drained &&
      !liveExecution.has(result.state);
    const onDrained = (result: PluginExecution) => {
      if (confirmed(result)) receipt.resolve(result);
    };
    this.#drainedExecutions.on(id, onDrained);
    const finished = new AbortController();
    const timeout = AbortSignal.timeout(3_000);
    try {
      const reply = this.cancel(
        { execution: id },
        context,
        AbortSignal.any([timeout, finished.signal]),
        async () => {
          if (child !== this.#child)
            throw new PluginServiceError(
              "interrupted",
              "Plugin engine stopped before it could confirm the stop",
            );
        },
      ).catch((error: unknown) => {
        if (
          error instanceof PluginServiceError &&
          (error.code === "interrupted" || (timeout.aborted && error.code === "cancelled"))
        )
          return undefined;
        throw error;
      });
      const result = await Promise.race([receipt.promise, reply]);
      if (!result || !confirmed(result)) return;
      await this.#drainCallbacks(id);
      return result;
    } finally {
      this.#drainedExecutions.off(id, onDrained);
      finished.abort();
    }
  }
  #send(child: ChildProcess, value: unknown) {
    if (child.connected) child.send(parseIpcMessage(HostMessageSchema, value), () => {});
  }
  #elicit(
    child: ChildProcess,
    callback: string,
    request: Record<string, PluginJson>,
    signal: AbortSignal,
  ): Promise<PluginAnswer> {
    if (jsonBytes(request) > interactionBytes)
      return Promise.reject(new PluginServiceError("invalid", pluginResultTooLarge));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const abort = () => {
        if (!this.#elicits.delete(id)) return;
        this.#send(child, { type: "elicitCancel", id });
        reject(new PluginServiceError("cancelled", "The question was cancelled"));
      };
      this.#elicits.set(id, {
        resolve: (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else {
        try {
          this.#send(child, { type: "elicit", id, callback, request });
        } catch (error) {
          this.#elicits.delete(id);
          signal.removeEventListener("abort", abort);
          reject(error);
        }
      }
    });
  }
  async #callback(
    child: ChildProcess,
    message: Extract<ReturnType<typeof EngineMessageSchema.parse>, { type: "callback" }>,
  ) {
    const controller = new AbortController();
    this.#callbacks.set(message.id, controller);
    // What `installedIfReady` may list: a request that starts no engine keeps none running either.
    const readyOnly =
      message.operation === "authorize" &&
      callbackOperations.authorize.input.safeParse(message.input).data?.operation === "installed";
    if (!readyOnly) this.#touch();
    try {
      let result: unknown;
      if (message.operation === "oauthConfiguration")
        result = (await this.#options.oauthConfiguration?.(
          callbackOperations.oauthConfiguration.input.parse(message.input).linked,
        )) ?? { clients: [] };
      else if (message.operation.startsWith("oauth")) {
        if (!this.#options.oauthBroker) throw new PluginBrokerError("unavailable");
        const operation = message.operation as PluginBrokerOperation;
        result = await this.#options.oauthBroker(
          operation,
          callbackOperations[operation].input.parse(message.input),
          controller.signal,
        );
      } else if (message.operation === "authorize") {
        result = await this.#devices.authorize(
          callbackOperations.authorize.input.parse(message.input),
          controller.signal,
        );
      } else if (message.operation === "webhookOrigin")
        result = (await this.webhookOrigin()) ?? null;
      else if (message.operation === "purgeAccountData") {
        await this.#options.purgeAccountData?.(
          callbackOperations.purgeAccountData.input.parse(message.input).plugins,
        );
        result = null;
      } else if (message.operation === "scrubRemovedWorkspacePlugin") {
        await this.#options.scrubRemovedWorkspacePlugin?.(
          callbackOperations.scrubRemovedWorkspacePlugin.input.parse(message.input).plugin,
        );
        result = null;
      } else if (message.operation === "scheduleAdmit") {
        result =
          (await this.#options.schedules?.admit(
            callbackOperations.scheduleAdmit.input.parse(message.input),
            this.#engine ?? undefined,
          )) ?? "decline";
      } else if (message.operation === "scheduleDecided") {
        const { runs } = callbackOperations.scheduleDecided.input.parse(message.input);
        result = (await this.#options.schedules?.decided(runs)) ?? runs.map(({ id }) => id);
      } else if (message.operation === "scheduleSettled") {
        await this.#options.schedules?.settled(
          callbackOperations.scheduleSettled.input.parse(message.input),
        );
        result = null;
      } else if (message.operation === "homeCall") {
        const input = callbackOperations.homeCall.input.parse(message.input);
        result = this.#options.homeCall
          ? await this.#options.homeCall(input, controller.signal)
          : { ok: false, code: "not_found", message: hiddenTargetMessage };
      } else if (message.operation === "changed") {
        const { plugin } = callbackOperations.changed.input.parse(message.input);
        await this.#options.dataChanged?.(plugin);
        result = null;
      } else if (message.operation === "toolsDropped") {
        const { plugin, at } = callbackOperations.toolsDropped.input.parse(message.input);
        await this.#options.toolsDropped?.(plugin, at);
        result = null;
      } else if (message.operation === "providers")
        result = await this.#devices.providers(
          callbackOperations.providers.input.parse(message.input),
          controller.signal,
        );
      else {
        result = await this.#devices.call(
          callbackOperations.providerCall.input.parse(message.input),
          controller.signal,
          (request, signal) => this.#elicit(child, message.id, request, signal),
        );
      }
      this.#send(child, {
        type: "callbackResult",
        id: message.id,
        result:
          callbackOperations[message.operation as keyof typeof callbackOperations].output.parse(
            result,
          ),
      });
    } catch (error) {
      this.#send(child, {
        type: "callbackError",
        id: message.id,
        error: {
          code: error instanceof PluginServiceError ? error.code : "engine",
          message:
            error instanceof PluginServiceError
              ? error.message.slice(0, 4000)
              : "Host callback failed",
          ...(error instanceof PluginBrokerError ? { brokerReason: error.reason } : {}),
        },
      });
    } finally {
      this.#callbacks.delete(message.id);
      if (!readyOnly) this.#touch();
    }
  }
  async request<K extends PluginOperation>(
    operation: K,
    input: PluginInput<K>,
    context: PluginCaller,
    signal?: AbortSignal,
    beforeSend?: BeforeSend,
  ): Promise<PluginOutput<K>> {
    signal?.throwIfAborted();
    if (this.#closed) throw new PluginServiceError("unavailable", "Plugin service is closed");
    const lifetime = signal ?? new AbortController().signal;
    const local = await this.#devices.route(
      operation,
      input,
      context,
      lifetime,
      async () =>
        this.#state.status === "unavailable" ||
        this.#state.status === "restarting" ||
        (this.#state.status !== "ready" && (await this.installedInventoryEmpty())),
    );
    if (local) {
      await beforeSend?.(null);
      lifetime.throwIfAborted();
      return (await this.#devices.request(local, input, context, lifetime)) as PluginOutput<K>;
    }
    const result = await this.#request(operation, input, context, signal, beforeSend);
    if (operation === "executions")
      return [
        ...(result as PluginExecution[]),
        ...this.#devices.active().filter((view) => view.caller === context.caller),
      ] as PluginOutput<K>;
    // A change of which version is active, an install replayed from its receipt included, is
    // answered once the skill record follows it.
    const plugin =
      operation === "install"
        ? (result as PluginOutput<"install">).status === "installed"
          ? (result as Extract<PluginOutput<"install">, { status: "installed" }>).plugin.id
          : undefined
        : operation === "activate"
          ? operations.activate.input.parse(input).plugin
          : operation === "remove"
            ? operations.remove.input.parse(input).plugin
            : undefined;
    if (plugin !== undefined) await this.reconcileSkills([plugin], signal);
    if (changesTools.has(operation)) this.#options.toolsChanged?.();
    return result;
  }
  /**
   * Make the skill record follow the committed active versions: a plugin's entry names its active
   * version, and a plugin with none has no entry. Idempotent, so a refresh that failed is repaired
   * by the next one: after every promotion, install and removal, and once each engine is ready,
   * for every plugin (without `plugins`). A plugin whose refresh fails keeps its entry until then.
   */
  async reconcileSkills(plugins?: readonly string[], signal?: AbortSignal) {
    const targets = plugins ?? [
      ...new Set([
        ...(await engineActiveVersions(this.#options.databaseUrl, this.#options.owner)).keys(),
        ...(await this.skillCache.plugins()),
      ]),
    ];
    await Promise.all(targets.map((plugin) => this.#refreshSkills(plugin, signal)));
  }
  /** The plugin's skill record, only while it names the active version; never wakes the engine. */
  async activeEntry(plugin: string) {
    const version =
      (await engineActiveVersions(this.#options.databaseUrl, this.#options.owner)).get(plugin) ??
      null;
    return this.skillCache.current(plugin, version);
  }
  /** One refresh at a time per plugin, each reading the active version when it starts. */
  readonly #skillRefreshes = new Map<string, Promise<void>>();
  #refreshSkills(plugin: string, signal?: AbortSignal): Promise<void> {
    const previous = this.#skillRefreshes.get(plugin) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        const active = async () =>
          (await engineActiveVersions(this.#options.databaseUrl, this.#options.owner)).get(plugin);
        const version = await active();
        if (version === undefined) await this.skillCache.remove(plugin);
        else if ((await this.skillCache.get(plugin))?.version !== version) {
          const context: PluginCaller = { caller: this.#options.owner, mode: "automatic" };
          // Written only while the version it read is still the active one.
          await this.skillCache.record(await this.skillFiles({ plugin }, context, signal), active);
        }
      } catch {
        this.#options.onDiagnostic?.("skill-record-refresh-failed");
      }
    });
    this.#skillRefreshes.set(plugin, next);
    void next.finally(() => {
      if (this.#skillRefreshes.get(plugin) === next) this.#skillRefreshes.delete(plugin);
    });
    return next;
  }
  resourcesRead = (
    input: PluginInput<"resourcesRead">,
    context: PluginCaller,
    signal?: AbortSignal,
  ) => this.#request("resourcesRead", input, context, signal);
  resourcesUpdate = (
    input: PluginInput<"resourcesUpdate">,
    context: PluginCaller,
    signal?: AbortSignal,
  ) => this.#request("resourcesUpdate", input, context, signal);
  async #request<K extends PluginOperation>(
    operation: K,
    input: PluginInput<K>,
    context: PluginCaller,
    signal?: AbortSignal,
    beforeSend?: BeforeSend,
    readyOnly = false,
  ): Promise<PluginOutput<K>> {
    signal?.throwIfAborted();
    const parsedInput = operations[operation].input.parse(input);
    if (!readyOnly) this.#touch();
    const child = readyOnly
      ? this.#state.status === "ready" && !this.#stopping
        ? this.#child
        : undefined
      : await this.#ready(signal);
    if (beforeSend) await beforeSend(this.#engine);
    signal?.throwIfAborted();
    if (!child?.connected || this.#child !== child)
      throw new PluginServiceError(
        "unavailable",
        "Plugin engine changed before the request was sent",
      );
    const id = randomUUID();
    const result = await new Promise<unknown>((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(id);
        this.#send(child, { type: "cancel", id });
        reject(
          new PluginServiceError(
            "cancelled",
            "Plugin operation cancelled; earlier calls may have taken effect",
          ),
        );
      };
      this.#pending.set(id, {
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", abort),
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (operation === "call" || operation === "execute") {
          const executionId = z
            .object({ executionId: z.string().optional() })
            .parse(parsedInput).executionId;
          if (executionId && child.connected)
            this.#executionChildren.set(executionId, this.#state.generation);
        }
        this.#send(child, {
          type: "request",
          id,
          operation,
          context,
          input: parsedInput,
        });
      } catch (error) {
        this.#pending.delete(id);
        signal?.removeEventListener("abort", abort);
        reject(error);
      }
    }).finally(() => {
      if (!readyOnly) this.#touch();
    });
    checkPluginOutputSize(operation, result);
    const parsed = operations[operation].output.parse(result) as PluginOutput<K>;
    const execution = z.object({ id: z.string(), drained: z.literal(true) }).safeParse(parsed).data;
    if (execution) await this.#drainCallbacks(execution.id);
    if (operation === "list") {
      const plugins = await Promise.all(
        operations.list.output.parse(parsed).map(async (plugin) => ({
          ...plugin,
          ...((await this.skillCache.current(plugin.id, plugin.activeVersion))?.hasPage
            ? { page: { kind: "plugin" as const, pluginId: plugin.id } }
            : {}),
        })),
      );
      return operations.list.output.parse(plugins) as PluginOutput<K>;
    }
    return parsed;
  }
  discardStream(id: string): void {
    if (this.#child) this.#send(this.#child, { type: "cancel", id });
  }
  async *readStream(id: string, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    const child = this.#child;
    if (!child) throw new PluginServiceError("unavailable", "Plugin engine is unavailable");
    const abort = () => {
      this.#send(child, { type: "cancel", id });
      this.#pulls
        .get(id)
        ?.reject(new PluginServiceError("cancelled", "Plugin page stream cancelled"));
      this.#pulls.delete(id);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.#streams += 1;
    try {
      while (true) {
        signal?.throwIfAborted();
        // An engine that ended between two reads answers no more; a new one knows nothing of it.
        if (this.#child !== child || !child.connected)
          throw new PluginServiceError("interrupted", "Plugin engine stopped during the reply");
        this.#touch();
        const chunk = await new Promise<{
          done: boolean;
          chunk?: string | undefined;
          error?: string | undefined;
        }>((resolve, reject) => {
          this.#pulls.set(id, { resolve, reject });
          this.#send(child, { type: "streamPull", id });
        });
        if (chunk.error) throw new PluginServiceError("interrupted", chunk.error);
        if (chunk.done) return;
        if (chunk.chunk) yield Buffer.from(chunk.chunk, "base64");
      }
    } finally {
      this.#streams -= 1;
      this.#touch();
      signal?.removeEventListener("abort", abort);
      this.#send(child, { type: "cancel", id });
      this.#pulls.delete(id);
    }
  }
  #inventoryEmpty(kind: EngineInventory): Promise<boolean> {
    return engineInventoryEmpty(this.#options.databaseUrl, kind, this.#options.owner).catch(
      () => false,
    );
  }
  installedInventoryEmpty(): Promise<boolean> {
    return this.#inventoryEmpty("apps");
  }
  #method<K extends PluginOperation>(operation: K, inventory?: EngineInventory) {
    return async (
      input: PluginInput<K>,
      context: PluginCaller,
      signal?: AbortSignal,
      beforeSend?: BeforeSend,
    ): Promise<PluginOutput<K>> => {
      signal?.throwIfAborted();
      if (inventory && !beforeSend && this.#state.status !== "ready") {
        const empty = await this.#inventoryEmpty(inventory);
        signal?.throwIfAborted();
        if (empty) return operations[operation].output.parse([]) as PluginOutput<K>;
      }
      return this.request(operation, input, context, signal, beforeSend);
    };
  }
  executionWasSent(id: string): boolean {
    return this.#executionChildren.has(id) || this.#devices.owns(id);
  }
  readonly health = this.#method("health");
  /**
   * Images for refs the owner's plugins declare, and for the catalog's, whose addresses come by
   * ref; a ref with none is left out. The Home reads them itself: showing a list of plugins starts
   * no engine.
   */
  async icons({
    refs,
    catalog,
  }: {
    refs: readonly string[];
    catalog?: Readonly<Record<string, string>>;
  }): Promise<{ icons: { ref: string; image: string }[] }> {
    const sources = pluginIconSources(
      refs,
      await enginePluginIcons(this.#options.databaseUrl, this.#options.owner),
      "plugin",
    );
    for (const [ref, src] of Object.entries(catalog ?? {}))
      sources.set(ref, { src, origin: "catalog" });
    this.#readIcons ??= import("./plugin-icon-reader.js").then((reader) =>
      reader.homePluginIcons(this.#resourceAbort.signal),
    );
    return { icons: await (await this.#readIcons)(sources) };
  }
  readonly list = this.#method("list", "apps");
  readonly installed = this.#method("installed", "apps");
  /** An inventory may use account status from a running engine without waking it. */
  async installedIfReady(
    input: PluginInput<"installed">,
    context: PluginCaller,
    signal?: AbortSignal,
  ): Promise<PluginOutput<"installed">> {
    if (this.#state.status !== "ready") return [];
    return this.#request("installed", input, context, signal, undefined, true).catch(
      (error: unknown) => {
        if (
          error instanceof PluginServiceError &&
          (error.code === "unavailable" || error.code === "interrupted")
        )
          return [];
        throw error;
      },
    );
  }
  readonly detail = this.#method("detail");
  readonly install = this.#method("install");
  readonly export = this.#method("export");
  readonly versions = this.#method("versions");
  readonly activate = this.#method("activate");
  readonly remove = this.#method("remove");
  readonly prepareTools = this.#method("prepareTools");
  readonly accounts = this.#method("accounts", "accounts");
  readonly pinOAuth = this.#method("pinOAuth");
  readonly prepareOAuth = this.#method("prepareOAuth");
  readonly oauthMethods = this.#method("oauthMethods");
  readonly startOAuth = this.#method("startOAuth");
  readonly completeOAuth = this.#method("completeOAuth");
  readonly cancelOAuth = this.#method("cancelOAuth");
  readonly oauthStatus = this.#method("oauthStatus");
  readonly scheduleApprovals = this.#method("scheduleApprovals");
  readonly skillsPage = this.#method("skillsPage");
  readonly saveOAuthApp = this.#method("saveOAuthApp");
  readonly removeOAuthApp = this.#method("removeOAuthApp");
  readonly oauthApps = this.#method("oauthApps", "signInApps");
  readonly keyRejected = this.#method("keyRejected");
  readonly identifyAccount = this.#method("identifyAccount");
  readonly createApiKeyAccount = this.#method("createApiKeyAccount");
  readonly updateAccount = this.#method("updateAccount");
  readonly removeAccount = this.#method("removeAccount");
  readonly reviewAccountLink = this.#method("reviewAccountLink");
  readonly linkAccount = this.#method("linkAccount");
  readonly unlinkAccount = this.#method("unlinkAccount");
  readonly search = this.#method("search");
  readonly describe = this.#method("describe");
  readonly resolveTools = this.#method("resolveTools");
  readonly call = this.#method("call");
  readonly execute = this.#method("execute");
  readonly resume = this.#method("resume");
  readonly answer = this.#method("answer");
  readonly cancel = this.#method("cancel");
  readonly executions = this.#method("executions");
  readonly skills = this.#method("skills");
  readonly skillFiles = this.#method("skillFiles");
  readonly manage = this.#method("manage");
  readonly agentWork = this.#method("agentWork");
  readonly provideAccounts = this.#method("provideAccounts");
  async #company(): Promise<EngineCompany> {
    return (await this.#options.company?.()) ?? noCompanyInEngine;
  }
  /**
   * The company changed what plugins may do. A running engine knows it once this is done, and the
   * next start reads it itself; for one that rests, other work may be due now.
   */
  async companyChanged(): Promise<void> {
    if (!this.#options.company) return;
    // One that starts now may have read what was before.
    await this.#starting?.catch(() => undefined);
    if (this.#state.status !== "ready") return this.#idleCheck ? this.#wake() : undefined;
    await this.request("company", await this.#company(), {
      caller: this.#options.owner,
      mode: "automatic",
    });
  }
  /** For one that may run nothing it starts no engine; the sender hears to try again later. */
  async webhook(
    input: PluginInput<"webhook">,
    context: PluginCaller,
    signal?: AbortSignal,
  ): Promise<PluginOutput<"webhook">> {
    if ((await this.#options.refusedPlugins?.())?.includes(input.plugin))
      throw new PluginServiceError("forbidden", "Plugin operation is not authorized");
    return this.request("webhook", input, context, signal);
  }
  readonly page = this.#method("page");
  deviceExecutions() {
    return this.#devices.active();
  }
  listExecutions(): PluginExecution[] {
    return [...this.#executions.values(), ...this.#devices.active()];
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#resourceAbort.abort();
    await this.#devices.close();
    await this.#resourceCheck;
    if (this.#restart) clearTimeout(this.#restart);
    if (this.#wakeTimer) clearTimeout(this.#wakeTimer);
    if (this.#idleCheck) clearInterval(this.#idleCheck);
    const child = this.#child;
    if (child) await this.#stopChild(child);
    await this.#stopping;
    await this.#cleaning;
    await Promise.allSettled(
      [...this.#engineCallbacks.values()].flatMap((pending) => [...pending.keys()]),
    );
    this.#config.secret = "0".repeat(64);
    this.#set({ status: "stopped", generation: this.#state.generation });
  }
}
