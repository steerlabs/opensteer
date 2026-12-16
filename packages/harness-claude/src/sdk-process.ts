import type { Options, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import {
  spawnSupervised,
  type HarnessProcessLaunchWrapper,
  type SupervisedProcess,
} from "@opensteer/harness";
import { supervisedExitCode } from "@opensteer/shared/processControl";
import { EventEmitter } from "node:events";

type Listener =
  ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void);

/**
 * A supervised Claude Code process as the SDK's custom-spawn child. The SDK
 * stops its child with `kill`, which must reach the whole supervised tree: it
 * becomes the supervisor's graceful stop (`SIGKILL` its forced stop) instead
 * of a signal to the supervisor process alone. The exit the SDK sees is the
 * supervisor's, which comes only once the tree is gone, with the target's status.
 */
export function claudeSdkProcess(supervised: SupervisedProcess): SpawnedProcess {
  const { child } = supervised;
  const exits = new EventEmitter();
  void supervised.exited.then(
    ({ code, signal }) => exits.emit("exit", code, signal),
    () => undefined,
  );
  const source = (event: "error" | "exit") => (event === "exit" ? exits : child);
  let killed = false;
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return supervisedExitCode(child.exitCode, process.platform);
    },
    get signalCode() {
      return child.signalCode;
    },
    kill(signal) {
      killed = true;
      // A failed control write means the supervisor is already gone, and its
      // closed control pipe has already ended the tree.
      void supervised.terminate(signal === "SIGKILL" ? 0 : undefined).catch(() => undefined);
      return true;
    },
    on(event: "error" | "exit", listener: Listener) {
      source(event).on(event, listener);
    },
    once(event: "error" | "exit", listener: Listener) {
      source(event).once(event, listener);
    },
    off(event: "error" | "exit", listener: Listener) {
      source(event).off(event, listener);
    },
  };
}

/**
 * Starts the SDK's child under the process supervisor with its errors
 * discarded, for a start of Claude no Run is made with.
 */
export function supervisedClaudeSpawn(options: {
  readonly cwd: string;
  readonly executable: string;
  readonly nodeExecutable?: string | undefined;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper | undefined;
  readonly started: (process: SupervisedProcess) => void;
}): NonNullable<Options["spawnClaudeCodeProcess"]> {
  return ({ args, command, cwd, env, signal }) => {
    const environment: Record<string, string> = {};
    for (const [name, value] of Object.entries(env))
      if (value !== undefined) environment[name] = value;
    const launch = {
      args,
      cwd: cwd ?? options.cwd,
      environment,
      executable: options.executable.endsWith(".js")
        ? (options.nodeExecutable ?? process.execPath)
        : command,
    };
    const supervised = spawnSupervised({
      ...(options.wrapProcessLaunch?.(launch) ?? launch),
      output: "raw",
      signal,
    });
    supervised.child.stderr.resume();
    options.started(supervised);
    return claudeSdkProcess(supervised);
  };
}
