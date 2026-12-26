import type { Options } from "@anthropic-ai/claude-agent-sdk";
import {
  spawnSupervised,
  supervisedSdkProcess,
  type HarnessProcessLaunchWrapper,
  type SupervisedProcess,
} from "@opensteer/harness";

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
    return supervisedSdkProcess(supervised);
  };
}
