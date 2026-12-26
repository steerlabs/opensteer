import { RequestError } from "@agentclientprotocol/sdk";
import {
  Deferred,
  spawnSupervised,
  type HarnessProcessLaunchWrapper,
  type SupervisedProcess,
} from "@opensteer/harness";

export interface AcpTerminalCreateParams {
  readonly args?: readonly string[];
  readonly command: string;
  readonly cwd?: string;
  readonly env?: readonly { readonly name: string; readonly value: string }[];
  readonly outputByteLimit?: number;
  readonly sessionId: string;
}

export interface AcpTerminalRefParams {
  readonly sessionId: string;
  readonly terminalId: string;
}

export interface AcpTerminalExitStatus {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

export interface AcpTerminalHandlers {
  readonly create: (params: AcpTerminalCreateParams) => Promise<{ readonly terminalId: string }>;
  readonly kill: (params: AcpTerminalRefParams) => Promise<Record<string, never>>;
  readonly output: (params: AcpTerminalRefParams) => Promise<{
    readonly exitStatus?: AcpTerminalExitStatus;
    readonly output: string;
    readonly truncated: boolean;
  }>;
  readonly release: (params: AcpTerminalRefParams) => Promise<Record<string, never>>;
  readonly waitForExit: (params: AcpTerminalRefParams) => Promise<AcpTerminalExitStatus>;
}

export interface AcpClientTerminals extends AcpTerminalHandlers {
  readonly dispose: () => Promise<void>;
}

const defaultOutputByteLimit = 4 * 1_024 * 1_024;
const maxOutputByteLimit = 8 * 1_024 * 1_024;
const maxTotalOutputBytes = 16 * 1_024 * 1_024;
const maxConcurrentTerminals = 16;
const maxUnreleasedTerminals = 64;
const maxReleasedSnapshots = 32;

interface OutputBuffer {
  bytes: number;
  readonly chunks: Buffer[];
  readonly limit: number;
  truncated: boolean;
}

interface ManagedTerminal {
  readonly buffer: OutputBuffer;
  readonly exit: Deferred<AcpTerminalExitStatus>;
  exitStatus: AcpTerminalExitStatus | undefined;
  readonly process: SupervisedProcess;
  released: boolean;
  readonly sessionId: string;
  readonly terminalId: string;
}

function trimOutputStart(buffer: OutputBuffer, removeBytes: number): void {
  let remaining = Math.min(removeBytes, buffer.bytes);
  while (remaining > 0 && buffer.chunks.length > 0) {
    const head = buffer.chunks[0]!;
    if (head.byteLength <= remaining) {
      buffer.chunks.shift();
      buffer.bytes -= head.byteLength;
      remaining -= head.byteLength;
    } else {
      buffer.chunks[0] = head.subarray(remaining);
      buffer.bytes -= remaining;
      remaining = 0;
    }
    buffer.truncated = true;
  }
}

function appendOutput(buffer: OutputBuffer, chunk: Buffer): void {
  if (chunk.byteLength === 0) return;
  buffer.chunks.push(chunk);
  buffer.bytes += chunk.byteLength;
  if (buffer.bytes > buffer.limit) {
    trimOutputStart(buffer, buffer.bytes - buffer.limit);
  }
}

function readOutput(buffer: OutputBuffer): string {
  let combined = Buffer.concat(buffer.chunks, buffer.bytes);
  if (buffer.truncated) {
    let offset = 0;
    while (offset < combined.byteLength && (combined[offset]! & 0xc0) === 0x80) {
      offset += 1;
    }
    if (offset > 0) combined = combined.subarray(offset);
  }
  return combined.toString("utf8");
}

function mergeEnvironment(
  base: Readonly<Record<string, string>>,
  overrides: readonly { readonly name: string; readonly value: string }[] | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.toUpperCase().startsWith("OPENSTEER_ACP_MCP_")) continue;
    result[key] = value;
  }
  for (const entry of overrides ?? []) {
    result[entry.name] = entry.value;
  }
  return result;
}

/**
 * Bounded ACP client-side terminal manager implementing `terminal/create`,
 * `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, and
 * `terminal/release` for ACP agents that advertise/use client terminals
 * (such as Devin).
 */
export function createAcpClientTerminals(options: {
  readonly onUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  readonly defaultCwd: string | (() => string);
  readonly environment: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);
  readonly shellCommands?: boolean;
  readonly signal?: AbortSignal | (() => AbortSignal);
  readonly spawn?: typeof spawnSupervised;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
}): AcpClientTerminals {
  const spawn = options.spawn ?? spawnSupervised;
  const terminals = new Map<string, ManagedTerminal>();
  let nextId = 1;
  let disposed = false;

  const enforceTotalOutputLimit = (): void => {
    let excess =
      Array.from(terminals.values()).reduce((sum, term) => sum + term.buffer.bytes, 0) -
      maxTotalOutputBytes;
    if (excess <= 0) return;
    for (const term of terminals.values()) {
      const before = term.buffer.bytes;
      trimOutputStart(term.buffer, excess);
      excess -= before - term.buffer.bytes;
      if (excess <= 0) return;
    }
  };

  const pruneReleasedSnapshots = (): void => {
    const released = Array.from(terminals.values()).filter((term) => term.released);
    let totalBytes = released.reduce((sum, term) => sum + term.buffer.bytes, 0);
    while (released.length > maxReleasedSnapshots || totalBytes > maxTotalOutputBytes) {
      const oldest = released.shift();
      if (!oldest) break;
      totalBytes -= oldest.buffer.bytes;
      terminals.delete(oldest.terminalId);
    }
  };

  const requireTerminal = (
    sessionId: string,
    terminalId: string,
    method: string,
  ): ManagedTerminal => {
    const term = terminals.get(terminalId);
    if (!term || term.sessionId !== sessionId || term.released) {
      throw new RequestError(
        -32602,
        `ACP ${method} received an unknown terminal ID '${terminalId}'.`,
      );
    }
    return term;
  };

  return {
    async create(params) {
      if (disposed) {
        throw new RequestError(-32603, "ACP terminal manager is closed.");
      }
      const all = Array.from(terminals.values());
      const unreleased = all.filter((term) => !term.released);
      if (unreleased.length >= maxUnreleasedTerminals) {
        throw new RequestError(
          -32603,
          `ACP terminal/create exceeded the limit of ${maxUnreleasedTerminals} unreleased terminals.`,
        );
      }
      const running = unreleased.filter((term) => term.exitStatus === undefined);
      if (running.length >= maxConcurrentTerminals) {
        throw new RequestError(
          -32603,
          `ACP terminal/create exceeded the limit of ${maxConcurrentTerminals} concurrent terminals.`,
        );
      }

      const useShell = options.shellCommands === true && (params.args?.length ?? 0) === 0;
      const executable = useShell
        ? process.platform === "win32"
          ? process.env.COMSPEC || "cmd.exe"
          : "/bin/sh"
        : params.command;
      const args = useShell
        ? process.platform === "win32"
          ? ["/d", "/s", "/c", params.command]
          : ["-c", params.command]
        : [...(params.args ?? [])];

      let child: SupervisedProcess;
      try {
        const baseCwd =
          typeof options.defaultCwd === "function" ? options.defaultCwd() : options.defaultCwd;
        const baseEnvironment =
          typeof options.environment === "function" ? options.environment() : options.environment;
        const baseSignal = typeof options.signal === "function" ? options.signal() : options.signal;
        const rawLaunch = {
          args,
          cwd: params.cwd ?? baseCwd,
          environment: mergeEnvironment(baseEnvironment, params.env),
          executable,
        };
        const wrappedLaunch = options.wrapProcessLaunch
          ? options.wrapProcessLaunch(rawLaunch, "command")
          : rawLaunch;
        child = spawn({
          ...wrappedLaunch,
          output: "raw",
          ...(baseSignal ? { signal: baseSignal } : {}),
          stdin: "closed",
        });
      } catch (error) {
        throw new RequestError(
          -32603,
          `Could not start terminal command '${params.command}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const terminalId = `opensteer-term-${nextId++}`;
      const limit = Math.min(
        Math.max(1_024, params.outputByteLimit ?? defaultOutputByteLimit),
        maxOutputByteLimit,
      );
      const terminal: ManagedTerminal = {
        buffer: { bytes: 0, chunks: [], limit, truncated: false },
        exit: new Deferred<AcpTerminalExitStatus>(),
        exitStatus: undefined,
        process: child,
        released: false,
        sessionId: params.sessionId,
        terminalId,
      };
      terminals.set(terminalId, terminal);

      const pump = async (stream: AsyncIterable<Buffer>): Promise<void> => {
        try {
          for await (const chunk of stream) {
            appendOutput(terminal.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            enforceTotalOutputLimit();
            options.onUpdate?.(params.sessionId, {
              sessionUpdate: "terminal_output_chunk",
              terminalId,
              data: chunk,
            });
          }
        } catch {
          // Ignore teardown read errors.
        }
      };

      const stdoutDone = pump(child.stdout);
      const stderrDone = pump(child.stderr);

      void child.exited
        .then(
          (exit) => ({ exitCode: exit.code, signal: exit.signal }),
          () => ({ exitCode: null, signal: null }),
        )
        .then(async (status) => {
          await Promise.race([
            Promise.allSettled([stdoutDone, stderrDone]),
            new Promise((resolve) => setTimeout(resolve, 1_000)),
          ]);
          terminal.exitStatus = status;
          terminal.exit.resolve(status);
          options.onUpdate?.(params.sessionId, {
            sessionUpdate: "terminal_update",
            terminalId,
            exitStatus: status,
          });
        });

      return { terminalId };
    },
    async output(params) {
      const term = requireTerminal(params.sessionId, params.terminalId, "terminal/output");
      return {
        ...(term.exitStatus ? { exitStatus: term.exitStatus } : {}),
        output: readOutput(term.buffer),
        truncated: term.buffer.truncated,
      };
    },
    async waitForExit(params) {
      const term = requireTerminal(params.sessionId, params.terminalId, "terminal/wait_for_exit");
      return term.exit.promise;
    },
    async kill(params) {
      const term = requireTerminal(params.sessionId, params.terminalId, "terminal/kill");
      await term.process.terminate(1_000).catch(() => undefined);
      return {};
    },
    async release(params) {
      const term = requireTerminal(params.sessionId, params.terminalId, "terminal/release");
      term.released = true;
      await term.process.terminate(1_000).catch(() => undefined);
      pruneReleasedSnapshots();
      return {};
    },
    async dispose() {
      disposed = true;
      const list = Array.from(terminals.values());
      terminals.clear();
      await Promise.allSettled(list.map((term) => term.process.terminate(500)));
    },
  };
}
