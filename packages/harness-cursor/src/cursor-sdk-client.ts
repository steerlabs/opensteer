import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentMessage,
  InteractionUpdate,
  ModelSelection as CursorSdkModelSelection,
  SDKUserMessage,
  SteerAckOutcome,
} from "@cursor/sdk";
import {
  createStderrTailCollector,
  spawnSupervised,
  waitForStderrTail,
  type HarnessProcessLaunchWrapper,
  type ProviderProtocolLogger,
  type StderrTailCollector,
  type SupervisedProcess,
} from "@opensteer/harness";
import { engineDiagnosticSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import {
  CursorAgentSdkRunnerError,
  decodeWorkerFrame,
  deserializeRunResult,
  deserializeRunnerFailure,
  encodeWorkerFrame,
  type CursorBackgroundShellEvent,
  type CursorWorkerAgentOptions,
  type CursorWorkerMessage,
  type CursorWorkerRequest,
  type CursorWorkerSendOptions,
  type DeserializedRunResult,
} from "./cursor-sdk-worker-protocol.js";
import { ensureCursorSdkWorkerScript } from "./cursor-sdk-worker-source.js";

const controlRpcTimeoutMs = 30_000;
const openRpcTimeoutMs = 60_000;
const workerShutdownGraceMs = 5_000;

export interface CursorContextUsage {
  readonly maxTokens: number;
  readonly usedTokens: number;
}

export interface CursorSdkRunHandle {
  readonly agentId: string;
  readonly cancel: () => Promise<void>;
  readonly runId: string;
  readonly steer: (text: string) => Promise<SteerAckOutcome>;
  readonly wait: Promise<DeserializedRunResult>;
}

export interface CursorSdkSessionSendInput {
  readonly listenBackgroundShells?: boolean;
  readonly message: string | SDKUserMessage;
  readonly onBackgroundShell?: (event: CursorBackgroundShellEvent) => void;
  readonly onDelta?: (update: InteractionUpdate) => void;
  readonly onStartupPhase?: (phase: string) => void;
  readonly options?: CursorWorkerSendOptions;
  readonly resume?: boolean;
  readonly summarize?: boolean;
}

export interface CursorSdkSessionHandle {
  readonly exited?: Promise<string>;
  readonly agentId: string;
  readonly close: () => Promise<void>;
  readonly isAlive: () => boolean;
  readonly listMessages: () => Promise<readonly AgentMessage[]>;
  readonly readContextUsage: () => Promise<CursorContextUsage | undefined>;
  readonly rewindAfterRun: (runId: string) => Promise<void>;
  readonly runCheckpointed: (runId?: string) => Promise<boolean>;
  readonly send: (input: CursorSdkSessionSendInput) => Promise<CursorSdkRunHandle>;
  readonly stopBackgroundShell: (shellId: string) => Promise<void>;
}

export interface CursorSdkOpenInput {
  readonly agentId?: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly operation: "create" | "resume";
  readonly options: CursorWorkerAgentOptions;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly providerSessionId: string;
  readonly storeCwd?: string;
  readonly threadId: string;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
}

export interface CursorSdkTextGenerateInput {
  readonly apiKey?: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly model?: CursorSdkModelSelection | string;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly stateRoot: string;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
}

export interface CursorSdkRunner {
  open(input: CursorSdkOpenInput): Promise<CursorSdkSessionHandle>;
  textGenerate(input: CursorSdkTextGenerateInput): Promise<DeserializedRunResult>;
}

interface PendingRpc {
  readonly method: string;
  readonly reject: (error: unknown) => void;
  readonly resolve: (value: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

interface SettledPromise<T> {
  readonly promise: Promise<T>;
  readonly reject: (error: unknown) => void;
  readonly resolve: (value: T) => void;
}

function createSettledPromise<T>(): SettledPromise<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

interface ActiveRunCallbacks {
  readonly done: SettledPromise<DeserializedRunResult>;
  readonly onDelta?: (update: InteractionUpdate) => void;
  readonly onStartupPhase?: (phase: string) => void;
  readonly protocolLogger?: ProviderProtocolLogger;
}

const requireFromHere = createRequire(import.meta.url);

function preferUnpackedAsarPath(filePath: string): string {
  const marker = `${sep}app.asar${sep}`;
  if (!filePath.includes(marker)) return filePath;
  const unpacked = filePath.replace(marker, `${sep}app.asar.unpacked${sep}`);
  return existsSync(unpacked) ? unpacked : filePath;
}

function resolveCursorSdkPath(specifier: string): string {
  try {
    const resolved = import.meta.resolve(specifier);
    if (resolved.startsWith("file:")) {
      return preferUnpackedAsarPath(fileURLToPath(resolved));
    }
  } catch {
    // Fall back to CJS resolution in test/custom loader environments.
  }
  return preferUnpackedAsarPath(requireFromHere.resolve(specifier));
}

function resolveCursorSdkPaths(): { readonly sdkPath: string; readonly sqlitePath: string } {
  return {
    sdkPath: resolveCursorSdkPath("@cursor/sdk"),
    sqlitePath: resolveCursorSdkPath("@cursor/sdk/sqlite"),
  };
}

function summarizeLoggedAgentOptions(options: CursorWorkerAgentOptions): Record<string, unknown> {
  return {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.name === undefined ? {} : { hasName: true }),
    ...(options.local === undefined
      ? {}
      : {
          local: {
            ...(options.local.cwd === undefined ? {} : { hasCwd: true }),
            ...(options.local.autoReview === undefined
              ? {}
              : { autoReview: options.local.autoReview }),
            ...(options.local.settingSources === undefined
              ? {}
              : { settingSources: options.local.settingSources }),
            ...(options.local.sandboxOptions === undefined
              ? {}
              : { sandboxEnabled: options.local.sandboxOptions.enabled }),
            ...(options.local.enableAgentRetries === undefined
              ? {}
              : { enableAgentRetries: options.local.enableAgentRetries }),
          },
        }),
  };
}

function summarizeLoggedSendOptions(
  options: CursorWorkerSendOptions | undefined,
): Record<string, unknown> {
  if (!options) return {};
  const mcpServerNames = options.mcpServers ? Object.keys(options.mcpServers).sort() : undefined;
  return {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(mcpServerNames === undefined ? {} : { hasMcpServers: true, mcpServerNames }),
    ...(options.local?.force === undefined ? {} : { force: options.local.force }),
  };
}

/**
 * One isolated Node worker process running `@cursor/sdk` over NDJSON stdio.
 * Scoped to a session (or one-shot `textGenerate`), so every process stays
 * strictly under the Run's own `wrapProcessLaunch` containment boundary.
 */
export class CursorSdkWorkerProcess {
  readonly #process: SupervisedProcess;
  readonly #stderr: StderrTailCollector;
  readonly #pending = new Map<string, PendingRpc>();
  readonly #runs = new Map<string, ActiveRunCallbacks>();
  readonly #backgroundListeners = new Map<string, (event: CursorBackgroundShellEvent) => void>();
  readonly #diagnosticSecrets: readonly string[];
  readonly #protocolLogger?: ProviderProtocolLogger;
  #alive = true;
  #closing = false;
  #nextId = 1;
  readonly exited: Promise<string>;

  private constructor(
    supervised: SupervisedProcess,
    diagnosticSecrets: readonly string[],
    protocolLogger?: ProviderProtocolLogger,
  ) {
    this.#process = supervised;
    this.#diagnosticSecrets = diagnosticSecrets;
    if (protocolLogger) this.#protocolLogger = protocolLogger;

    this.#stderr = createStderrTailCollector(supervised.stderr, {
      maxChars: 16_384,
      maxLines: 80,
      ...(protocolLogger ? { protocolLogger } : {}),
      secrets: diagnosticSecrets,
    });

    const stdoutDrain = (async () => {
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let buffer = "";
      try {
        for await (const chunk of supervised.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/u, "");
            buffer = buffer.slice(newline + 1);
            if (line.trim().length > 0) this.#parseAndHandleLine(line);
            newline = buffer.indexOf("\n");
          }
        }
        const trailing = buffer + decoder.decode();
        if (trailing.trim().length > 0) this.#parseAndHandleLine(trailing.replace(/\r$/u, ""));
      } catch {
        // Stream close/reset errors during teardown are handled by process exit.
      }
    })();

    this.exited = supervised.exited.then(async (exit) => {
      this.#alive = false;
      await stdoutDrain.catch(() => undefined);
      const stderrTail = await waitForStderrTail(this.#stderr, 250).catch(() => "");
      const redactedTail = stderrTail
        ? redactNetworkCredentials(stderrTail, this.#diagnosticSecrets)
        : "";
      const message = redactedTail
        ? `Cursor SDK worker exited (code ${exit.code ?? "null"}, signal ${exit.signal ?? "none"}): ${redactedTail.slice(-1_200)}`
        : `Cursor SDK worker exited unexpectedly (code ${exit.code ?? "null"}, signal ${exit.signal ?? "none"}).`;
      const failure = new CursorAgentSdkRunnerError("worker.exit", new Error(message));
      for (const [id, pending] of this.#pending.entries()) {
        if (pending.timer) clearTimeout(pending.timer);
        this.#pending.delete(id);
        pending.reject(new CursorAgentSdkRunnerError(pending.method, new Error(message)));
      }
      for (const [sendId, run] of this.#runs.entries()) {
        this.#runs.delete(sendId);
        run.done.reject(failure);
      }
      return message;
    });
  }

  #parseAndHandleLine(line: string): void {
    let frame: CursorWorkerMessage;
    try {
      frame = decodeWorkerFrame(line) as CursorWorkerMessage;
    } catch {
      this.#protocolLogger?.logMeta("worker.invalid-frame", { preview: line.slice(0, 500) });
      return;
    }
    this.#handleMessage(frame);
  }

  static async spawn(options: {
    readonly cwd: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly nodeExecutable: string;
    readonly protocolLogger?: ProviderProtocolLogger;
    readonly runtimeCacheDirectory?: string;
    readonly workerScriptPath?: string;
    readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
  }): Promise<CursorSdkWorkerProcess> {
    const workerScript =
      options.workerScriptPath ??
      (await ensureCursorSdkWorkerScript(options.runtimeCacheDirectory));
    const resolvedPaths = options.workerScriptPath ? undefined : resolveCursorSdkPaths();
    const rawEnvironment: Record<string, string> = {
      ...options.environment,
      ...(resolvedPaths
        ? {
            OPENSTEER_CURSOR_SDK_PATH: resolvedPaths.sdkPath,
            OPENSTEER_CURSOR_SQLITE_PATH: resolvedPaths.sqlitePath,
          }
        : {}),
    };
    // Never pass Electron's run-as-node variable through to child processes started by the SDK.
    delete rawEnvironment.ELECTRON_RUN_AS_NODE;

    const launch = {
      args: [workerScript],
      cwd: options.cwd,
      environment: rawEnvironment,
      executable: options.nodeExecutable,
    };
    const wrapped = options.wrapProcessLaunch ? options.wrapProcessLaunch(launch) : launch;
    const supervised = spawnSupervised({
      args: wrapped.args,
      cwd: wrapped.cwd,
      environment: wrapped.environment,
      executable: wrapped.executable,
      output: "raw",
    });
    return new CursorSdkWorkerProcess(
      supervised,
      engineDiagnosticSecrets(wrapped.environment),
      options.protocolLogger,
    );
  }

  isAlive(): boolean {
    return this.#alive && !this.#closing;
  }

  nextId(): string {
    const id = `cursor-rpc-${this.#nextId}`;
    this.#nextId += 1;
    return id;
  }

  setBackgroundListener(
    sessionId: string,
    listener: ((event: CursorBackgroundShellEvent) => void) | undefined,
  ): void {
    if (listener) this.#backgroundListeners.set(sessionId, listener);
    else this.#backgroundListeners.delete(sessionId);
  }

  registerRun(sendId: string, callbacks: ActiveRunCallbacks): void {
    this.#runs.set(sendId, callbacks);
  }

  unregisterRun(sendId: string): void {
    this.#runs.delete(sendId);
  }

  async request<T>(
    frame: CursorWorkerRequest,
    method: string,
    timeoutMs: number | null = controlRpcTimeoutMs,
  ): Promise<T> {
    if (!this.#alive) {
      throw new CursorAgentSdkRunnerError(method, new Error("Cursor SDK worker is not running."));
    }
    const stdin = this.#process.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new CursorAgentSdkRunnerError(method, new Error("Cursor SDK worker stdin is closed."));
    }
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(frame.id);
              reject(
                new CursorAgentSdkRunnerError(
                  method,
                  new Error(`Cursor SDK worker ${method} timed out after ${timeoutMs}ms.`),
                ),
              );
            }, timeoutMs);
      timer?.unref?.();
      this.#pending.set(frame.id, {
        method,
        reject,
        resolve: resolve as (value: unknown) => void,
        timer,
      });
      try {
        stdin.write(encodeWorkerFrame(frame));
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(frame.id);
        reject(new CursorAgentSdkRunnerError(method, error));
      }
    });
  }

  async close(): Promise<void> {
    if (this.#closing) {
      await this.exited.catch(() => undefined);
      return;
    }
    this.#closing = true;
    try {
      if (this.#alive) {
        const id = this.nextId();
        await this.request({ id, type: "close" }, "worker.close", 3_000).catch(() => undefined);
      }
    } finally {
      if (this.#alive) {
        await this.#process.terminate(workerShutdownGraceMs).catch(() => undefined);
      }
      await this.exited.catch(() => undefined);
    }
  }

  #handleMessage(frame: CursorWorkerMessage): void {
    switch (frame.type) {
      case "response": {
        const pending = this.#pending.get(frame.id);
        if (!pending) return;
        if (pending.timer) clearTimeout(pending.timer);
        this.#pending.delete(frame.id);
        if (frame.ok) {
          pending.resolve(frame.result);
        } else {
          pending.reject(
            frame.error
              ? deserializeRunnerFailure(frame.error)
              : new CursorAgentSdkRunnerError(pending.method, new Error("Cursor SDK worker error")),
          );
        }
        return;
      }
      case "delta": {
        const run = this.#runs.get(frame.sendId);
        if (!run) return;
        run.protocolLogger?.logIncoming("interaction.update", {
          sendId: frame.sendId,
          update: frame.update,
        });
        run.onDelta?.(frame.update);
        return;
      }
      case "startupPhase": {
        const run = this.#runs.get(frame.sendId);
        run?.onStartupPhase?.(frame.phase);
        return;
      }
      case "backgroundShell": {
        this.#backgroundListeners.get(frame.sessionId)?.(frame.event);
        return;
      }
      case "protocolLog": {
        this.#protocolLogger?.logIncoming("worker.protocolLog", frame.event);
        return;
      }
      case "runDone": {
        const run = this.#runs.get(frame.sendId);
        if (!run) return;
        this.#runs.delete(frame.sendId);
        if (frame.ok && frame.result) {
          const result = deserializeRunResult(frame.result);
          run.protocolLogger?.logIncoming("run.completed", {
            durationMs: result.durationMs,
            model: result.model,
            status: result.status,
          });
          run.done.resolve(result);
        } else {
          const error = frame.error
            ? deserializeRunnerFailure(frame.error)
            : new CursorAgentSdkRunnerError("run.wait", new Error("Cursor SDK run failed."));
          run.protocolLogger?.logIncoming("run.failed", {
            error: error.message,
            method: error.method,
          });
          run.done.reject(error);
        }
      }
    }
  }
}

export interface CursorSdkProcessRunnerOptions {
  readonly nodeExecutable: string;
  readonly runtimeCacheDirectory?: string;
  /** Injectable worker entry script path for unit tests verifying real NDJSON worker IPC. */
  readonly workerScriptPath?: string;
}

/**
 * Spawns one isolated Node worker per session (and per one-shot `textGenerate`),
 * keeping every subprocess bound to the Run's own `wrapProcessLaunch` containment.
 */
export class CursorSdkProcessRunner implements CursorSdkRunner {
  readonly #options: CursorSdkProcessRunnerOptions;

  constructor(options: CursorSdkProcessRunnerOptions) {
    this.#options = options;
  }

  async open(input: CursorSdkOpenInput): Promise<CursorSdkSessionHandle> {
    const worker = await CursorSdkWorkerProcess.spawn({
      cwd: input.cwd,
      environment: input.environment,
      nodeExecutable: this.#options.nodeExecutable,
      ...(input.protocolLogger ? { protocolLogger: input.protocolLogger } : {}),
      ...(this.#options.runtimeCacheDirectory
        ? { runtimeCacheDirectory: this.#options.runtimeCacheDirectory }
        : {}),
      ...(this.#options.workerScriptPath
        ? { workerScriptPath: this.#options.workerScriptPath }
        : {}),
      ...(input.wrapProcessLaunch ? { wrapProcessLaunch: input.wrapProcessLaunch } : {}),
    });
    const sessionId = worker.nextId();
    input.protocolLogger?.logOutgoing("agent.open", {
      ...(input.agentId ? { agentId: input.agentId } : {}),
      operation: input.operation,
      options: summarizeLoggedAgentOptions(input.options),
    });

    let opened: { readonly agentId: string };
    try {
      opened = await worker.request<{ readonly agentId: string }>(
        {
          ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
          id: sessionId,
          operation: input.operation,
          options: input.options,
          providerSessionId: input.providerSessionId,
          ...(input.storeCwd === undefined ? {} : { storeCwd: input.storeCwd }),
          threadId: input.threadId,
          type: "open",
        },
        `agent.${input.operation}`,
        openRpcTimeoutMs,
      );
    } catch (error) {
      await worker.close().catch(() => undefined);
      throw error;
    }

    input.protocolLogger?.logIncoming("agent.opened", { agentId: opened.agentId });

    let closed = false;
    return {
      agentId: opened.agentId,
      exited: worker.exited,
      isAlive: () => !closed && worker.isAlive(),
      send: async (sendInput) => {
        const sendId = worker.nextId();
        const done = createSettledPromise<DeserializedRunResult>();
        // Prevent unhandled rejection if caller fails before awaiting `wait`.
        done.promise.catch(() => undefined);
        if (sendInput.onBackgroundShell) {
          worker.setBackgroundListener(sessionId, sendInput.onBackgroundShell);
        }
        worker.registerRun(sendId, {
          done,
          ...(sendInput.onDelta ? { onDelta: sendInput.onDelta } : {}),
          ...(sendInput.onStartupPhase ? { onStartupPhase: sendInput.onStartupPhase } : {}),
          ...(input.protocolLogger ? { protocolLogger: input.protocolLogger } : {}),
        });
        input.protocolLogger?.logOutgoing(sendInput.resume ? "run.resume" : "run.start", {
          options: summarizeLoggedSendOptions(sendInput.options),
          ...(sendInput.resume ? { resume: true } : {}),
          ...(sendInput.summarize ? { summarize: true } : {}),
        });

        let started: { readonly agentId: string; readonly runId: string };
        try {
          started = await worker.request<{ readonly agentId: string; readonly runId: string }>(
            {
              id: sendId,
              ...(sendInput.listenBackgroundShells === undefined
                ? {}
                : { listenBackgroundShells: sendInput.listenBackgroundShells }),
              message: sendInput.message,
              ...(sendInput.options === undefined ? {} : { options: sendInput.options }),
              ...(sendInput.resume === undefined ? {} : { resume: sendInput.resume }),
              sessionId,
              ...(sendInput.summarize === undefined ? {} : { summarize: sendInput.summarize }),
              type: "send",
            },
            sendInput.resume ? "run.resume" : "run.start",
            openRpcTimeoutMs,
          );
        } catch (error) {
          worker.unregisterRun(sendId);
          throw error;
        }

        input.protocolLogger?.logIncoming("run.started", {
          agentId: started.agentId,
          runId: started.runId,
        });

        return {
          agentId: started.agentId,
          runId: started.runId,
          wait: done.promise,
          steer: async (text) => {
            input.protocolLogger?.logOutgoing("run.steer", { runId: started.runId });
            const outcome = await worker.request<SteerAckOutcome>(
              { id: worker.nextId(), sendId, text, type: "steer" },
              "run.steer",
              controlRpcTimeoutMs,
            );
            input.protocolLogger?.logIncoming("run.steered", { outcome, runId: started.runId });
            return outcome;
          },
          cancel: async () => {
            input.protocolLogger?.logOutgoing("run.cancel", { runId: started.runId });
            await worker.request(
              { id: worker.nextId(), sendId, type: "cancel" },
              "run.cancel",
              controlRpcTimeoutMs,
            );
          },
        };
      },
      stopBackgroundShell: async (shellId) => {
        await worker.request(
          { id: worker.nextId(), sessionId, shellId, type: "stopBackgroundShell" },
          "backgroundShell.stop",
          controlRpcTimeoutMs,
        );
      },
      listMessages: async () =>
        worker.request<readonly AgentMessage[]>(
          { id: worker.nextId(), sessionId, type: "listMessages" },
          "agent.messages.list",
          controlRpcTimeoutMs,
        ),
      readContextUsage: async () => {
        const result = await worker.request<CursorContextUsage | null>(
          { id: worker.nextId(), sessionId, type: "readContextUsage" },
          "agent.checkpoint.load",
          controlRpcTimeoutMs,
        );
        return result ?? undefined;
      },
      runCheckpointed: async (runId) =>
        worker.request<boolean>(
          {
            id: worker.nextId(),
            ...(runId === undefined ? {} : { runId }),
            sessionId,
            type: "runCheckpointed",
          },
          "agent.run.get",
          controlRpcTimeoutMs,
        ),
      rewindAfterRun: async (runId) => {
        await worker.request(
          { id: worker.nextId(), runId, sessionId, type: "rewindAfterRun" },
          "agent.rewind",
          controlRpcTimeoutMs,
        );
      },
      close: async () => {
        if (closed) return;
        closed = true;
        worker.setBackgroundListener(sessionId, undefined);
        input.protocolLogger?.logOutgoing("agent.close", { agentId: opened.agentId });
        try {
          if (worker.isAlive()) {
            await worker
              .request(
                { id: worker.nextId(), sessionId, type: "closeSession" },
                "agent.close",
                5_000,
              )
              .catch(() => undefined);
          }
        } finally {
          await worker.close();
        }
      },
    };
  }

  async textGenerate(input: CursorSdkTextGenerateInput): Promise<DeserializedRunResult> {
    const worker = await CursorSdkWorkerProcess.spawn({
      cwd: input.cwd,
      environment: input.environment,
      nodeExecutable: this.#options.nodeExecutable,
      ...(this.#options.runtimeCacheDirectory
        ? { runtimeCacheDirectory: this.#options.runtimeCacheDirectory }
        : {}),
      ...(this.#options.workerScriptPath
        ? { workerScriptPath: this.#options.workerScriptPath }
        : {}),
      ...(input.wrapProcessLaunch ? { wrapProcessLaunch: input.wrapProcessLaunch } : {}),
    });
    const requestId = worker.nextId();
    const onAbort = () => {
      void worker
        .request(
          { id: worker.nextId(), textGenerateId: requestId, type: "cancelTextGenerate" },
          "textGenerate.cancel",
          3_000,
        )
        .catch(() => undefined);
    };
    if (input.signal.aborted) {
      await worker.close().catch(() => undefined);
      throw Object.assign(new Error("Cursor text generation aborted."), { name: "AbortError" });
    }
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const raw = await worker.request<
        import("./cursor-sdk-worker-protocol.js").SerializedRunResult
      >(
        {
          ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
          cwd: input.cwd,
          id: requestId,
          ...(input.model === undefined ? {} : { model: input.model }),
          prompt: input.prompt,
          stateRoot: input.stateRoot,
          type: "textGenerate",
        },
        "textGenerate",
        180_000,
      );
      return deserializeRunResult(raw);
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      await worker.close().catch(() => undefined);
    }
  }
}
