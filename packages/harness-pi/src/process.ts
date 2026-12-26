import { supervisedExitCode } from "@opensteer/shared/processControl";
import {
  engineDiagnosticSecrets,
  networkCredentialSecrets,
  redactNetworkCredentials,
  safeMessage,
} from "@opensteer/shared/safeMessage";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { OpensteerError } from "@opensteer/core";
import { finished } from "node:stream/promises";
import { scheduler } from "node:timers/promises";
import {
  collectStreamText,
  createStderrTailCollector,
  noopProtocolLogger,
  spawnSupervised,
  waitForStderrTail,
  type HarnessProcessLaunchWrapper,
  type ProviderProtocolLogger,
  type StderrTailCollector,
} from "@opensteer/harness";
import {
  PiLineFramer,
  isResponse,
  optionalString,
  parsePiMessage,
  protocolError,
  type JsonObject,
  type PiMessage,
} from "./protocol.js";

interface PendingCommand {
  readonly command: string;
  readonly reject: (error: unknown) => void;
  readonly resolve: (message: PiMessage) => void;
  timeout?: NodeJS.Timeout;
}

export interface PiLaunch {
  /** The Runner's own verified Node, never `process.execPath`: the desktop app hosts the Runner inside Electron. */
  readonly nodeExecutable: string;
  /** The staged `dist/bundle/cli.js` the catalog's `script` runtime names. */
  readonly executable: string;
}

/**
 * What starts Pi with that Node. It trusts the certificates its computer trusts where the Runner
 * does, or an AI service behind a company's own certificate authority would list its models and
 * then answer no message. An argument and not Node's variable for it: Pi hands its environment to
 * the commands an agent runs.
 */
export const piCommand = (script: string): readonly string[] =>
  process.env.NODE_USE_SYSTEM_CA === "1" ? ["--use-system-ca", script] : [script];

export const piProtocolLineBytes = 8 * 1_024 * 1_024;
export const piWriteBufferBytes = 4 * 1_024 * 1_024;
const maxStderrBytes = 256 * 1_024;
const requestTimeoutMs = 30_000;
const shutdownGraceMs = 5_000;

export interface PiRpcCommandOptions {
  /**
   * When false, a timeout rejects only this command's promise without failing
   * or terminating the RPC session (used for best-effort probes like `get_state`).
   */
  readonly failOnTimeout?: boolean;
}

export interface PiRpcClientOptions {
  readonly args: readonly string[];
  readonly shutdownGraceMs?: number | undefined;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  /** Additional sensitive tokens to scrub from stderr and protocol logs. */
  readonly extraSecrets?: readonly string[];
  readonly launch: PiLaunch;
  readonly onEvent: (event: PiMessage) => void;
  readonly onFailure: (error: OpensteerError) => void;
  /** Optional observer invoked when a non-JSON / non-protocol stdout line is tolerated. */
  readonly onNonProtocolLine?: (preview: string) => void;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly signal: AbortSignal;
  /**
   * Present only for a Run's own Pi process. Sign-in, sign-out, inspection and
   * the catalog read run Runner-side and are never wrapped.
   */
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
}

/**
 * One `pi --mode rpc` process, framed the way Pi documents it.
 *
 * Pi has no handshake: the process is usable the moment it is spawned and the
 * first command's response proves it (pi-facts §1 measured 176 ms from spawn to
 * the first response). What has to be watched for instead is Pi's one silent
 * failure: resuming a session recorded under another working directory makes it
 * print a y/N fork prompt on **stderr** and exit **0** with no protocol output
 * at all (pi-facts §1, §3, risk 5). `exitedWithoutProtocolOutput` is that exact
 * signature, and the driver turns it into a hard failure rather than a fork.
 */
export class PiRpcClient {
  readonly #shutdownGraceMs: number;
  readonly #onEvent: PiRpcClientOptions["onEvent"];
  readonly #onFailure: PiRpcClientOptions["onFailure"];
  readonly #onNonProtocolLine: PiRpcClientOptions["onNonProtocolLine"];
  readonly #protocolLogger: ProviderProtocolLogger;
  readonly #pending = new Map<string, PendingCommand>();
  readonly #process: ReturnType<typeof spawnSupervised>;
  readonly #secrets: readonly string[];
  readonly #networkSecrets: readonly string[];
  readonly #stderrCollector: StderrTailCollector;
  readonly #stdoutTask: Promise<void>;
  readonly #abortSignal: AbortSignal;
  #abortListener: (() => void) | undefined;
  #closePromise: Promise<void> | undefined;
  #closing = false;
  #failure: OpensteerError | undefined;
  #nextCommandId = 1;
  #protocolLines = 0;
  #queuedWriteBytes = 0;
  #writeTail: Promise<void> = Promise.resolve();

  private constructor(options: PiRpcClientOptions) {
    this.#shutdownGraceMs = options.shutdownGraceMs ?? shutdownGraceMs;
    this.#onEvent = options.onEvent;
    this.#onFailure = options.onFailure;
    this.#onNonProtocolLine = options.onNonProtocolLine;
    this.#protocolLogger = options.protocolLogger ?? noopProtocolLogger;
    this.#abortSignal = options.signal;
    this.#secrets = [
      ...engineDiagnosticSecrets(options.environment),
      ...(options.extraSecrets ?? []),
    ].filter((secret) => secret.length > 0);
    const launch = {
      args: [...piCommand(options.launch.executable), "--mode", "rpc", ...options.args],
      cwd: options.cwd,
      environment: options.environment,
      executable: options.launch.nodeExecutable,
    };
    // The wrapper runs last so the Runner's launch seam sees the complete
    // command: every provider flag, the working directory, and the environment
    // are already in place.
    const wrapped = options.wrapProcessLaunch ? options.wrapProcessLaunch(launch) : launch;
    this.#networkSecrets = networkCredentialSecrets(wrapped.environment);
    this.#process = spawnSupervised({
      args: wrapped.args,
      cwd: wrapped.cwd,
      environment: wrapped.environment,
      executable: wrapped.executable,
      // Bounds what stderr may retain. The protocol stream is read from the
      // child directly instead of through this budget: silently dropping
      // protocol bytes past a byte count would desynchronize the session.
      maxOutputBytes: maxStderrBytes,
    });
    this.#stderrCollector = createStderrTailCollector(this.#process.stderr, {
      maxChars: maxStderrBytes,
      maxLines: 200,
      protocolLogger: this.#protocolLogger,
      secrets: [...this.#networkSecrets, ...this.#secrets],
    });
    this.#process.child.once("error", (error) => {
      this.#protocolLogger.logMeta("process_error", { error });
      this.#fail(toPiProcessError(error, "Pi process error"));
    });
    void this.#process.exited.then(async ({ code, signal }) => {
      if (this.#closing || this.#failure) return;
      const stderrTail = await waitForStderrTail(this.#stderrCollector);
      if (this.#closing || this.#failure) return;
      this.#protocolLogger.logMeta("process_exit", {
        code,
        protocolLines: this.#protocolLines,
        signal,
      });
      this.#fail(
        new OpensteerError({
          code: "harness_error",
          details: {
            code,
            protocolLines: this.#protocolLines,
            signal,
            ...(stderrTail ? { stderr: this.stderrDiagnostic(stderrTail) } : {}),
          },
          message: `Pi exited unexpectedly (${formatExit(code, signal)})`,
        }),
      );
    });
    this.#stdoutTask = this.#readStdout();
    if (options.signal.aborted) void this.close(0);
    else {
      this.#abortListener = () => void this.close();
      options.signal.addEventListener("abort", this.#abortListener, { once: true });
    }
  }

  static start(options: PiRpcClientOptions): PiRpcClient {
    return new PiRpcClient(options);
  }

  get failed(): boolean {
    return this.#failure !== undefined;
  }

  /** The cwd/session mismatch signature: a clean exit that never spoke the protocol. */
  get exitedWithoutProtocolOutput(): boolean {
    return (
      this.#protocolLines === 0 &&
      supervisedExitCode(this.#process.child.exitCode, process.platform) === 0
    );
  }

  get exited(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    return this.#process.exited;
  }

  stderrText(): string {
    return this.#stderrCollector.tail(maxStderrBytes).trim();
  }

  stderrDiagnostic(precollected?: string): string {
    let stderr = (precollected ?? this.stderrText()).trim();
    if (!stderr) return "";
    for (const secret of this.#secrets) stderr = stderr.replaceAll(secret, "[REDACTED]");
    return safeMessage(new Error(stderr), stderrSafeMessageOptions);
  }

  /**
   * Sends one command and resolves with Pi's `response` line. A `success:false`
   * response is a refusal the caller usually has to read (a model that is not
   * available, a prompt sent while the agent is streaming), so it is returned
   * rather than thrown; `requireOk` turns it into an error where a refusal has
   * no meaning.
   */
  async command(
    type: string,
    params: JsonObject = {},
    timeoutMs: number | null = requestTimeoutMs,
    options: PiRpcCommandOptions = {},
  ): Promise<PiMessage> {
    this.#assertUsable();
    const failOnTimeout = options.failOnTimeout ?? true;
    const id = `os-${this.#nextCommandId}`;
    this.#nextCommandId += 1;
    let pending: PendingCommand | undefined;
    const response = new Promise<PiMessage>((resolve, reject) => {
      pending = { command: type, reject, resolve };
      if (timeoutMs !== null) {
        const timeout = setTimeout(() => {
          if (this.#pending.get(id) !== pending) return;
          const error = new OpensteerError({
            code: "timeout",
            details: { command: type, timeoutMs },
            message: `Pi did not answer ${type} within ${timeoutMs}ms`,
            retryable: true,
          });
          if (failOnTimeout) {
            this.#fail(error);
          } else {
            this.#pending.delete(id);
            this.#protocolLogger.logMeta("command_timeout_nonfatal", {
              command: type,
              id,
              timeoutMs,
            });
            reject(error);
          }
        }, timeoutMs);
        timeout.unref?.();
        pending.timeout = timeout;
      }
      this.#pending.set(id, pending);
    });
    try {
      await this.send({ ...params, id, type });
    } catch (error) {
      const current = this.#pending.get(id);
      if (current) {
        if (current.timeout) clearTimeout(current.timeout);
        this.#pending.delete(id);
        current.reject(error);
      }
    }
    return response;
  }

  /** The same, for a command whose refusal the driver has no way to act on. */
  async requireOk(
    type: string,
    params: JsonObject = {},
    timeoutMs: number | null = requestTimeoutMs,
  ): Promise<PiMessage> {
    const response = await this.command(type, params, timeoutMs);
    if (response.success !== true) {
      throw protocolError(
        `Pi refused ${type}: ${redactNetworkCredentials(
          optionalString(response.error) ?? "no reason",
          this.#networkSecrets,
        )}`,
      );
    }
    return response;
  }

  /** Writes one client message that expects no response (`extension_ui_response`). */
  async send(message: JsonObject): Promise<void> {
    this.#assertUsable();
    this.#protocolLogger.logOutgoing(optionalString(message.type) ?? "rpc", message);
    const data = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
    if (data.byteLength > piProtocolLineBytes) {
      const error = protocolError(`Outbound Pi message exceeded ${piProtocolLineBytes} bytes`);
      this.#fail(error);
      throw error;
    }
    if (this.#queuedWriteBytes + data.byteLength > piWriteBufferBytes) {
      const error = protocolError(`Pi write buffer exceeded ${piWriteBufferBytes} bytes`);
      this.#fail(error);
      throw error;
    }
    this.#queuedWriteBytes += data.byteLength;
    const write = this.#writeTail.then(async () => {
      this.#assertUsable();
      await this.#writeBuffer(data);
    });
    this.#writeTail = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      const failure = toPiProcessError(error, "Failed to write to Pi");
      this.#fail(failure);
      throw failure;
    } finally {
      this.#queuedWriteBytes -= data.byteLength;
    }
  }

  /**
   * Waits for Pi to exit. Closing stdin is Pi's documented graceful shutdown
   * and it exits 0; the supervisor's process-group termination is the fallback
   * for a process that ignores it (pi-facts §12).
   */
  close(graceMs = this.#shutdownGraceMs): Promise<void> {
    this.#closePromise ??= this.#close(graceMs);
    return this.#closePromise;
  }

  async #close(graceMs: number): Promise<void> {
    this.#closing = true;
    if (this.#abortListener) {
      this.#abortSignal.removeEventListener("abort", this.#abortListener);
      this.#abortListener = undefined;
    }
    this.#rejectPending(
      new OpensteerError({ code: "harness_error", message: "Pi RPC connection closed" }),
    );
    const stdin = this.#process.child.stdin;
    if (stdin && !stdin.destroyed) stdin.end();
    if (graceMs > 0) {
      await Promise.race([
        this.#process.exited,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
    }
    await this.#process.terminate(0);
    await Promise.allSettled([
      this.#stdoutTask,
      this.#stderrCollector.waitForFlush(100),
      this.#writeTail,
    ]);
  }

  async #readStdout(): Promise<void> {
    const stdout = this.#process.child.stdout;
    if (!stdout) return;
    try {
      const framer = new PiLineFramer(piProtocolLineBytes, isRunEcho);
      for await (const chunk of stdout) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        for (const line of framer.push(buffer)) {
          const pending = this.#processLine(line);
          if (pending) await pending;
        }
      }
      const trailing = framer.finish();
      if (trailing) await this.#processLine(trailing);
    } catch (error) {
      this.#fail(toPiProcessError(error, "Pi stdout failed"));
    }
  }

  #processLine(line: Buffer): Promise<void> | undefined {
    let message: PiMessage;
    try {
      message = parsePiMessage(line);
    } catch {
      // User extensions or native libraries may write non-JSON diagnostic noise
      // to stdout. Log and tolerate it instead of killing a healthy session.
      const preview = this.#redactPreview(line.toString("utf8").trim()).slice(0, 512);
      this.#protocolLogger.logMeta("stdout_non_protocol", { preview });
      this.#onNonProtocolLine?.(preview);
      return;
    }
    this.#protocolLines += 1;
    this.#protocolLogger.logIncoming(message.type, message);
    if (isResponse(message)) {
      const id = optionalString(message.id);
      if (!id) {
        if (optionalString(message.command) === "parse") {
          this.#deliverEvent(message);
        } else {
          this.#protocolLogger.logMeta("response_without_id", {
            command: optionalString(message.command) ?? null,
          });
        }
        return;
      }
      const pending = this.#pending.get(id);
      if (!pending) {
        this.#protocolLogger.logMeta("unknown_response_id", {
          command: optionalString(message.command) ?? null,
          id,
        });
        return;
      }
      this.#pending.delete(id);
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.resolve(message);
      // A single read can also contain the events caused by this command. Let
      // the caller record its response before processing those events.
      return scheduler.yield();
    }
    this.#deliverEvent(message);
    return undefined;
  }

  #deliverEvent(message: PiMessage): void {
    try {
      this.#onEvent(message);
    } catch (error) {
      this.#fail(toPiProcessError(error, "Pi event handling failed"));
    }
  }

  #redactPreview(value: string): string {
    let redacted = redactNetworkCredentials(value, this.#networkSecrets);
    for (const secret of this.#secrets) redacted = redacted.replaceAll(secret, "[REDACTED]");
    return redacted;
  }

  async #writeBuffer(data: Buffer): Promise<void> {
    const stdin = this.#process.child.stdin;
    if (!stdin) throw new Error("Pi stdin is unavailable");
    await new Promise<void>((resolve, reject) => {
      stdin.write(data, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  #assertUsable(): void {
    if (this.#failure) throw this.#failure;
    if (this.#closing) {
      throw new OpensteerError({ code: "harness_error", message: "Pi RPC connection is closing" });
    }
  }

  #fail(error: OpensteerError): void {
    if (this.#failure || this.#closing) return;
    this.#failure = error;
    this.#rejectPending(error);
    try {
      this.#onFailure(error);
    } finally {
      void this.#process.terminate(0);
    }
  }

  #rejectPending(error: unknown): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const request of pending) {
      if (request.timeout) clearTimeout(request.timeout);
      request.reject(error);
    }
  }
}

/**
 * Runs one short-lived Pi process to completion and returns what it printed.
 * Inspection, the catalog read and the version check all need exactly this and
 * nothing of the session machinery.
 */
export async function runPiCommand(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly launch: PiLaunch;
  readonly maxOutputBytes?: number;
  readonly signal: AbortSignal;
  /** Written to the process before its stdin is closed; a one-shot RPC command. */
  readonly stdin?: string;
  readonly timeoutMs: number;
}): Promise<{ readonly code: number | null; readonly stderr: string; readonly stdout: string }> {
  const lifetime = new AbortController();
  const abort = () => lifetime.abort(options.signal.reason);
  if (options.signal.aborted) abort();
  else options.signal.addEventListener("abort", abort, { once: true });
  const supervised = spawnSupervised({
    args: [...piCommand(options.launch.executable), ...options.args],
    cwd: options.cwd,
    environment: options.environment,
    executable: options.launch.nodeExecutable,
    maxOutputBytes: options.maxOutputBytes ?? 4 * 1_024 * 1_024,
    signal: lifetime.signal,
  });
  const stdinClosed = finished(supervised.child.stdin, { readable: false }).catch(
    (error: unknown) => {
      // A one-shot inspection can exit without reading stdin. With no input to
      // deliver, that broken pipe leaves the command's output and status intact.
      if (
        (options.stdin === undefined || options.stdin === "") &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EPIPE"
      )
        return;
      throw toPiProcessError(error, "Pi stdin could not be closed");
    },
  );
  try {
    supervised.child.stdin.end(options.stdin ?? "");
    const [stdout, stderr, exit] = await withTimeout(
      Promise.all([
        collectStreamText(supervised.stdout),
        collectStreamText(supervised.stderr),
        supervised.exited.catch((error: unknown) => {
          throw toPiProcessError(error, "Pi could not be started");
        }),
        stdinClosed,
      ]),
      options.timeoutMs,
      {
        timeoutError: () =>
          new OpensteerError({
            code: "timeout",
            message: `Pi did not finish within ${options.timeoutMs}ms`,
            retryable: true,
          }),
      },
    );
    return {
      code: exit.code,
      stderr: redactNetworkCredentials(stderr, networkCredentialSecrets(options.environment)),
      stdout,
    };
  } finally {
    options.signal.removeEventListener("abort", abort);
    await supervised.terminate(0).catch(() => undefined);
  }
}

const stderrSafeMessageOptions = {
  fallback: "Pi stderr was unavailable",
  maximumLength: 8_000,
  redactions: [
    { pattern: /Bearer\s+\S+/giu, replacement: "Bearer [REDACTED]" },
    { pattern: /os_secret_[A-Za-z0-9_-]+/gu, replacement: "[OPAQUE_CREDENTIAL]" },
  ],
} as const;

/**
 * Not the shared normalization: a launch that cannot find the staged Pi tree is
 * the one process failure the driver reports as a missing install rather than
 * as a harness fault, because inspection turns `not_found` into "unavailable".
 */
export function toPiProcessError(error: unknown, fallback: string): OpensteerError {
  if (error instanceof OpensteerError) return error;
  return new OpensteerError({
    cause: error,
    code:
      typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
        ? "not_found"
        : "harness_error",
    message: error instanceof Error ? `${fallback}: ${error.message}` : fallback,
  });
}

function formatExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) return `code ${code}`;
  if (signal !== null) return `signal ${signal}`;
  return "unknown status";
}

/**
 * `agent_end` repeats every message of the run, images included, which the
 * driver has already received one by one and never reads again. It alone may
 * outgrow the line bound: a run's prompt and steers each fill their own line.
 */
function isRunEcho(head: Buffer): boolean {
  return head.toString("latin1").startsWith('{"type":"agent_end"');
}
