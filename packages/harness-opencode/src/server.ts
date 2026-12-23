import { OpensteerError } from "@opensteer/core";
import {
  createStderrTailCollector,
  Deferred,
  spawnSupervised,
  waitForStderrTail,
  type HarnessProcessLaunchWrapper,
  type ProviderProtocolLogger,
  type StderrTailCollector,
  type SupervisedProcess,
} from "@opensteer/harness";
import { engineDiagnosticSecrets } from "@opensteer/shared/safeMessage";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { OpencodeApi } from "./api.js";
import { TESTED_OPENCODE_VERSION } from "./config.js";
import { mergeOpencodeRunConfiguration } from "./configuration.js";
import {
  harnessFailure,
  isDatabaseLockedError,
  OpencodeProtocolError,
  OpencodeServerExitedError,
  redactOpencode,
} from "./failures.js";
import { opencodeBasicToken } from "./http.js";
import type { OpencodeServerLedger } from "./server-ledger.js";
import {
  isSupportedOpencodeVersion,
  OPENCODE_SUPPORTED_VERSION_RANGE,
  opencodeServerCapabilities,
  type OpencodeServerCapabilities,
} from "./version.js";

const dataHomeStartups = new Map<string, Promise<unknown>>();
const tailBytes = 16 * 1024;
const maxDatabaseLockRetries = 3;
const defaultDatabaseLockRetryDelayMs = 250;

export interface OpencodeTransportSettings {
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly headerTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly silenceTimeoutMs?: number;
  readonly maxEventLineBytes?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconcileTimeoutMs?: number;
  readonly settleMs?: number;
  readonly idleShutdownMs?: number;
  readonly databaseLockRetryDelayMs?: number;
  readonly maxServerCrashRetries?: number;
}

export interface OpencodeServerOptions {
  readonly ambient?: boolean;
  readonly args?: readonly string[];
  readonly transport?: OpencodeTransportSettings | undefined;
  readonly disableModelsFetch?: boolean;
  readonly diagnosticSecrets?: readonly string[];
  readonly configHome: string;
  readonly cacheHome: string;
  readonly dataHome: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  /**
   * `"run"` starts a server that reads the Workspace's configuration and
   * instructions and disables background compaction; `"inspect"` starts a
   * utility server with project/Claude config disabled. When omitted, inferred
   * from whether `runConfiguration` is present.
   */
  readonly mode?: "run" | "inspect";
  /**
   * Optional configuration document layered via `OPENCODE_CONFIG_CONTENT`.
   * For `"run"` servers, `compaction: { background: false }` is always merged
   * on top so compaction runs inline and emits `session.compaction.*` events.
   */
  readonly runConfiguration?: string;
  readonly signal?: AbortSignal;
  readonly stateHome: string;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
  readonly workingDirectory: string;
  readonly ledger?: OpencodeServerLedger;
  readonly protocolLogger?: ProviderProtocolLogger;
}

/** What a utility server leaves out: the Workspace's configuration, instructions and Claude Code files. */
export const opencodeUtilityEnvironment = Object.freeze({
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
});

export function opencodeShellEnvironment(
  environment: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith("OPENCODE_")),
  );
}

export async function whileAlive<T>(exited: AbortSignal, work: Promise<T>): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        if (exited.aborted) reject(exited.reason);
        else {
          abort = () => reject(exited.reason);
          exited.addEventListener("abort", abort, { once: true });
        }
      }),
    ]);
  } finally {
    if (abort) exited.removeEventListener("abort", abort);
  }
}

export class OpencodeServer {
  readonly exited: Promise<OpencodeServerExitedError>;
  readonly exitSignal: AbortSignal;
  readonly secrets: string[];
  readonly pid: number | undefined;
  readonly #process: SupervisedProcess;
  readonly #stderrCollector: StderrTailCollector;
  readonly #protocolLoggers = new Set<ProviderProtocolLogger>();
  readonly #ready = new Deferred<URL>();
  readonly #lifetime = new AbortController();
  #forgetLedger: (() => Promise<void>) | undefined;
  #stopPromise: Promise<void> | undefined;

  readonly password: string;
  readonly transport: OpencodeTransportSettings;

  private constructor(
    process: SupervisedProcess,
    password: string,
    secrets: readonly string[],
    transport: OpencodeTransportSettings,
    protocolLogger?: ProviderProtocolLogger,
  ) {
    this.password = password;
    this.transport = transport;
    this.pid = process.child.pid;

    this.#process = process;
    this.secrets = [...secrets, password, opencodeBasicToken(password)];
    if (protocolLogger) this.#protocolLoggers.add(protocolLogger);
    this.exitSignal = this.#lifetime.signal;
    this.#stderrCollector = createStderrTailCollector(process.stderr, {
      secrets: this.secrets,
      onLine: (line) => {
        for (const logger of this.#protocolLoggers) logger.logStderr(line);
      },
    });
    this.exited = process.exited.then(
      async ({ code, signal }) => {
        await waitForStderrTail(this.#stderrCollector, 250);
        const fullTail = redactOpencode(this.#stderrCollector.tail(4_000), this.secrets);
        return new OpencodeServerExitedError(
          code,
          signal,
          this.#diagnosticTail(fullTail),
          fullTail,
        );
      },
      async (error: unknown) => {
        await waitForStderrTail(this.#stderrCollector, 250);
        const message = redactOpencode(String(error), this.secrets);
        return new OpencodeServerExitedError(null, null, message, message);
      },
    );
    void this.exited.then((error) => {
      this.#lifetime.abort(error);
      void this.#forgetLedger?.();
    });
    void this.#readStdout();
  }

  get isRunning(): boolean {
    return !this.exitSignal.aborted;
  }

  attachProtocolLogger(logger: ProviderProtocolLogger): () => void {
    this.#protocolLoggers.add(logger);
    return () => {
      this.#protocolLoggers.delete(logger);
    };
  }

  static async start(options: OpencodeServerOptions): Promise<RunningOpencodeServer> {
    const previous = dataHomeStartups.get(options.dataHome) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => OpencodeServer.#startWithRetry(options));
    dataHomeStartups.set(options.dataHome, current);
    try {
      return await current;
    } finally {
      if (dataHomeStartups.get(options.dataHome) === current)
        dataHomeStartups.delete(options.dataHome);
    }
  }

  static async #startWithRetry(options: OpencodeServerOptions): Promise<RunningOpencodeServer> {
    const retryDelayMs =
      options.transport?.databaseLockRetryDelayMs ?? defaultDatabaseLockRetryDelayMs;
    let attempt = 0;
    while (true) {
      try {
        return await OpencodeServer.#startOnce(options);
      } catch (error) {
        if (
          attempt >= maxDatabaseLockRetries ||
          options.signal?.aborted ||
          !isDatabaseLockedError(error)
        ) {
          throw error;
        }
        attempt += 1;
        options.protocolLogger?.logMeta("server.sqlite_busy_retry", {
          attempt,
          maxRetries: maxDatabaseLockRetries,
        });
        await delay(
          retryDelayMs,
          undefined,
          options.signal ? { signal: options.signal } : undefined,
        );
      }
    }
  }

  static async #startOnce(options: OpencodeServerOptions): Promise<RunningOpencodeServer> {
    options.signal?.throwIfAborted();
    const password = randomBytes(24).toString("base64url");
    const isolatedHome = join(options.configHome, "home");
    if (!options.ambient) await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
    const mode = options.mode ?? (options.runConfiguration === undefined ? "inspect" : "run");
    const launch = {
      args: [...(options.args ?? []), "serve", "--hostname", "127.0.0.1", "--port", "0"],
      cwd: options.workingDirectory,
      executable: options.executable,
      environment: {
        ...opencodeShellEnvironment(options.environment),
        ...(mode === "inspect"
          ? opencodeUtilityEnvironment
          : {
              OPENCODE_CONFIG_CONTENT: mergeOpencodeRunConfiguration(options.runConfiguration),
            }),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        ...(options.disableModelsFetch ? { OPENCODE_DISABLE_MODELS_FETCH: "1" } : {}),
        OPENCODE_PASSWORD: password,
        ...(options.ambient
          ? {}
          : {
              OPENCODE_TEST_HOME: isolatedHome,
              XDG_CACHE_HOME: options.cacheHome,
              XDG_CONFIG_HOME: options.configHome,
              XDG_DATA_HOME: options.dataHome,
              XDG_STATE_HOME: options.stateHome,
            }),
      },
    };
    const wrapped = options.wrapProcessLaunch?.(launch) ?? launch;
    const child = spawnSupervised({
      ...wrapped,
      output: "raw",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const server = new OpencodeServer(
      child,
      password,
      [...engineDiagnosticSecrets(wrapped.environment), ...(options.diagnosticSecrets ?? [])],
      options.transport ?? {},
      options.protocolLogger,
    );
    const timeoutMs = options.transport?.startupTimeoutMs ?? 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const baseUrl = await whileAlive(
        server.exitSignal,
        Promise.race([
          server.#ready.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new OpensteerError({
                    code: "timeout",
                    message: `OpenCode did not start within ${timeoutMs}ms`,
                    retryable: true,
                  }),
                ),
              timeoutMs,
            );
          }),
        ]),
      );
      if (options.ledger && server.pid !== undefined) {
        server.#forgetLedger = await options.ledger.track({
          pgid: server.pid,
          port: Number(baseUrl.port),
          args: launch.args,
        });
      }
      const probe = Object.assign(server, {
        baseUrl,
        version: "",
        capabilities: opencodeServerCapabilities(TESTED_OPENCODE_VERSION),
      });
      const { version } = await probe.api().info();
      if (!isSupportedOpencodeVersion(version)) {
        throw new OpensteerError({
          code: "harness_error",
          details: {
            supportedRange: OPENCODE_SUPPORTED_VERSION_RANGE,
            testedVersion: TESTED_OPENCODE_VERSION,
            version,
          },
          message: `OpenCode server reported ${version}, expected ${OPENCODE_SUPPORTED_VERSION_RANGE}`,
        });
      }
      return Object.assign(server, {
        baseUrl,
        version,
        capabilities: opencodeServerCapabilities(version),
      });
    } catch (error) {
      await server.stop().catch(() => undefined);
      throw harnessFailure(error, "OpenCode startup failed", server.secrets);
    } finally {
      clearTimeout(timer);
    }
  }

  api(
    this: RunningOpencodeServer,
    directory?: string,
    protocolLogger?: ProviderProtocolLogger,
  ): OpencodeApi {
    return new OpencodeApi(
      {
        baseUrl: this.baseUrl,
        password: this.password,
        signal: this.exitSignal,
        secrets: this.secrets,
      },
      directory,
      {
        ...this.transport,
        ...(protocolLogger ? { protocolLogger } : {}),
      },
    );
  }

  stop(): Promise<void> {
    this.#stopPromise ??= (async () => {
      try {
        if (!this.exitSignal.aborted) {
          await this.#process.terminate(5_000).catch((error: unknown) => {
            if (!this.exitSignal.aborted) throw error;
          });
        }
      } finally {
        await this.#forgetLedger?.();
      }
    })();
    return this.#stopPromise;
  }

  async #readStdout(): Promise<void> {
    const decoder = new StringDecoder();
    let tail = "";
    try {
      for await (const chunk of this.#process.stdout) {
        tail += decoder.write(chunk);
        let newline = tail.indexOf("\n");
        while (newline >= 0) {
          const line = tail.slice(0, newline);
          tail = tail.slice(newline + 1);
          const address = /listening on\s+(http:\/\/\S+)/iu.exec(line)?.[1];
          if (address) {
            const url = new URL(address);
            if (url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) {
              throw new OpencodeProtocolError("OpenCode announced a non-loopback address");
            }
            this.#ready.resolve(url);
          }
          newline = tail.indexOf("\n");
        }
        tail = tail.slice(-tailBytes);
      }
    } catch (error) {
      this.#lifetime.abort(error);
      // Still terminate a process that published an invalid listening address.
      this.#stopPromise ??= this.#process.terminate(5_000);
      void this.#stopPromise.catch(() => undefined);
    }
  }

  #diagnosticTail(
    fullTail = redactOpencode(this.#stderrCollector.tail(4_000), this.secrets),
  ): string {
    const lines = fullTail
      .trim()
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const meaningful = lines.filter(
      (line) => !/^opensteer-process-supervisor:\s*target stopped:/iu.test(line),
    );
    const selected = meaningful.length > 0 ? meaningful : lines;
    return selected.slice(-5).join(" | ").slice(0, 2_000);
  }
}

export type RunningOpencodeServer = OpencodeServer & {
  readonly baseUrl: URL;
  readonly version: string;
  readonly capabilities: OpencodeServerCapabilities;
};
