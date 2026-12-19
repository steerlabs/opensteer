import { OpensteerError } from "@opensteer/core";
import {
  Deferred,
  spawnSupervised,
  type HarnessProcessLaunchWrapper,
  type SupervisedProcess,
} from "@opensteer/harness";
import { engineDiagnosticSecrets } from "@opensteer/shared/safeMessage";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { OpencodeApi } from "./api.js";
import { TESTED_OPENCODE_VERSION } from "./config.js";
import {
  harnessFailure,
  OpencodeProtocolError,
  OpencodeServerExitedError,
  redactOpencode,
} from "./failures.js";
import { opencodeBasicToken } from "./http.js";

const dataHomeStartups = new Map<string, Promise<unknown>>();
const tailBytes = 16 * 1024;

export interface OpencodeTransportSettings {
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly headerTimeoutMs?: number;
  readonly silenceTimeoutMs?: number;
  readonly maxEventLineBytes?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconcileTimeoutMs?: number;
  readonly settleMs?: number;
}

export interface OpencodeServerOptions {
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
   * A Run's server reads the Workspace's own configuration and instructions as
   * OpenCode does, with this configuration document layered over them. A
   * server without one (inspection, background text) reads neither.
   */
  readonly runConfiguration?: string;
  readonly signal?: AbortSignal;
  readonly stateHome: string;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
  readonly workingDirectory: string;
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
  readonly #process: SupervisedProcess;
  readonly #ready = new Deferred<URL>();
  readonly #lifetime = new AbortController();
  #tail = "";
  #stopPromise: Promise<void> | undefined;

  readonly password: string;
  readonly transport: OpencodeTransportSettings;

  private constructor(
    process: SupervisedProcess,
    password: string,
    secrets: readonly string[],
    transport: OpencodeTransportSettings,
  ) {
    this.password = password;
    this.transport = transport;

    this.#process = process;
    this.secrets = [...secrets, password, opencodeBasicToken(password)];
    this.exitSignal = this.#lifetime.signal;
    this.exited = process.exited.then(
      ({ code, signal }) => new OpencodeServerExitedError(code, signal, this.#diagnosticTail()),
      (error: unknown) =>
        new OpencodeServerExitedError(null, null, redactOpencode(String(error), this.secrets)),
    );
    void this.exited.then((error) => this.#lifetime.abort(error));
    void this.#readStdout();
    void this.#readStderr();
  }

  static async start(
    options: OpencodeServerOptions,
  ): Promise<OpencodeServer & { readonly baseUrl: URL }> {
    const previous = dataHomeStartups.get(options.dataHome) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => OpencodeServer.#startOnce(options));
    dataHomeStartups.set(options.dataHome, current);
    try {
      return await current;
    } finally {
      if (dataHomeStartups.get(options.dataHome) === current)
        dataHomeStartups.delete(options.dataHome);
    }
  }

  static async #startOnce(options: OpencodeServerOptions) {
    options.signal?.throwIfAborted();
    const password = randomBytes(24).toString("base64url");
    const isolatedHome = join(options.configHome, "home");
    await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
    const launch = {
      args: [...(options.args ?? []), "serve", "--hostname", "127.0.0.1", "--port", "0"],
      cwd: options.workingDirectory,
      executable: options.executable,
      environment: {
        ...opencodeShellEnvironment(options.environment),
        ...(options.runConfiguration === undefined
          ? opencodeUtilityEnvironment
          : { OPENCODE_CONFIG_CONTENT: options.runConfiguration }),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        ...(options.disableModelsFetch ? { OPENCODE_DISABLE_MODELS_FETCH: "1" } : {}),
        OPENCODE_PASSWORD: password,
        OPENCODE_TEST_HOME: isolatedHome,
        XDG_CACHE_HOME: options.cacheHome,
        XDG_CONFIG_HOME: options.configHome,
        XDG_DATA_HOME: options.dataHome,
        XDG_STATE_HOME: options.stateHome,
      },
    };
    const wrapped = options.wrapProcessLaunch?.(launch) ?? launch;
    const process = spawnSupervised({
      ...wrapped,
      output: "raw",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const server = new OpencodeServer(
      process,
      password,
      [...engineDiagnosticSecrets(wrapped.environment), ...(options.diagnosticSecrets ?? [])],
      options.transport ?? {},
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
      const started = Object.assign(server, { baseUrl });
      const { version } = await started.api().info();
      if (version !== TESTED_OPENCODE_VERSION)
        throw new OpensteerError({
          code: "harness_error",
          details: { testedVersion: TESTED_OPENCODE_VERSION, version },
          message: `OpenCode server reported ${version}, expected ${TESTED_OPENCODE_VERSION}`,
        });
      return started;
    } catch (error) {
      await server.stop().catch(() => undefined);
      throw harnessFailure(error, "OpenCode startup failed", server.secrets);
    } finally {
      clearTimeout(timer);
    }
  }

  api(this: OpencodeServer & { readonly baseUrl: URL }, directory?: string): OpencodeApi {
    return new OpencodeApi(
      { baseUrl: this.baseUrl, password: this.password, signal: this.exitSignal },
      directory,
      this.transport,
    );
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.exitSignal.aborted
      ? Promise.resolve()
      : this.#process.terminate(5_000).catch(async (error: unknown) => {
          if (!this.exitSignal.aborted) throw error;
        });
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

  async #readStderr(): Promise<void> {
    const decoder = new StringDecoder();
    try {
      for await (const chunk of this.#process.stderr) {
        this.#tail = (this.#tail + decoder.write(chunk)).slice(-tailBytes);
      }
    } catch {
      // The exit signal reports the process failure.
    }
  }

  #diagnosticTail(): string {
    return (
      redactOpencode(this.#tail, this.secrets)
        .trim()
        .split(/\r?\n/u)
        .findLast(Boolean)
        ?.slice(0, 2_000) ?? ""
    );
  }
}

export type RunningOpencodeServer = Awaited<ReturnType<typeof OpencodeServer.start>>;
