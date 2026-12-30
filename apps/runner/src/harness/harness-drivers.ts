import type { HarnessKind } from "@opensteer/core";
import type { EngineInstallationResolver, HarnessDriver } from "@opensteer/harness";
import { AcpAgentDriver } from "@opensteer/harness-acp";
import { AntigravityHarnessDriver } from "@opensteer/harness-antigravity";
import {
  ClaudeHarnessDriver,
  claudeAgentSdk,
  inspectClaudeExecutable,
} from "@opensteer/harness-claude";
import { CodexHarnessDriver, packagedCodexExecutable } from "@opensteer/harness-codex";
import { CopilotHarnessDriver } from "@opensteer/harness-copilot";
import { CursorHarnessDriver } from "@opensteer/harness-cursor";
import { GrokHarnessDriver, installedGrokExecutable } from "@opensteer/harness-grok";
import { MuseHarnessDriver, installedMuseExecutable } from "@opensteer/harness-muse";
import { OpencodeHarnessDriver, packagedOpencodeExecutable } from "@opensteer/harness-opencode";
import { PiHarnessDriver, packagedPiExecutable } from "@opensteer/harness-pi";

/**
 * What every driver may need from the Runner itself, as opposed to from the
 * distribution that named its executable.
 */
export interface HarnessDriverRuntime {
  /**
   * The Node interpreter this Runner verified at startup. An engine published
   * as JavaScript is run with it, and so is a helper program a driver writes
   * for an engine to call: `process.execPath` is Electron when the Desktop
   * hosts the Runner, and Electron is not a Node interpreter.
   */
  readonly nodeExecutable: string;
  /**
   * Writable storage owned by this Runner installation. Downloaded engines
   * publish immutable verified releases here; distributions never package it,
   * and drivers never search the person's PATH for it.
   */
  readonly runtimeCacheDirectory: string;
  /**
   * Where model server apps keep their own settings — the person's home on
   * their own computer. Tests point it at a temporary home.
   */
  readonly modelServerHome?: string;
  /** A Cloud Computer, where nobody may be there to answer an engine's own question. */
  readonly cloudComputer?: boolean;
}

export interface HarnessDriverFactory {
  /** Construct the driver for the executable this distribution named. */
  readonly create: (
    executable: string,
    runtime: HarnessDriverRuntime,
    versions?: EngineInstallationResolver,
  ) => HarnessDriver;
  /**
   * Where the Runner looks when no distribution named an executable: the
   * package this Runner declares for an engine whose bytes it ships, or the
   * documented install location for one the person installs themselves. Only
   * the driver package knows it, so it is declared beside the factory rather
   * than restated in the configuration.
   */
  readonly defaultExecutable?: () => string;
}

/** The distribution or installed-CLI executable for a non-downloaded engine. */
export function defaultHarnessExecutable(kind: HarnessKind): string {
  const executable = harnessDriverFactories[kind].defaultExecutable?.();
  if (!executable) throw new Error(`${kind} has no distribution executable`);
  return executable;
}

/**
 * The Runner's half of the harness catalog: one factory per catalog kind.
 * `Record<HarnessKind, …>` is what makes a catalog entry with no driver on
 * this side a compile error rather than a kind that silently never registers.
 */
export const harnessDriverFactories: Record<HarnessKind, HarnessDriverFactory> = {
  acp: {
    create: (_, runtime) =>
      new AcpAgentDriver({ kind: "acp", cache: runtime.runtimeCacheDirectory }),
  },
  kiro: {
    create: (executable) => new AcpAgentDriver({ kind: "kiro", executable }),
    defaultExecutable: () => "kiro-cli",
  },
  fx: {
    create: (executable) => new AcpAgentDriver({ kind: "fx", executable }),
    defaultExecutable: () => "fx",
  },
  antigravity: {
    create: (_executable, runtime) =>
      new AntigravityHarnessDriver({
        nodeExecutable: runtime.nodeExecutable,
        runtimeCacheDirectory: runtime.runtimeCacheDirectory,
      }),
  },
  claude: {
    create: (executable, runtime) =>
      new ClaudeHarnessDriver({
        executable,
        sdk: claudeAgentSdk,
        nodeExecutable: runtime.nodeExecutable,
        inspectExecutable: (path, environment) =>
          inspectClaudeExecutable(path, environment, runtime.nodeExecutable),
      }),
    defaultExecutable: () => "claude",
  },
  codex: {
    create: (executable, _runtime, versions) =>
      new CodexHarnessDriver({ launch: { arguments: [], executable, versions } }),
    defaultExecutable: packagedCodexExecutable,
  },
  copilot: {
    create: (executable) => new CopilotHarnessDriver({ executable }),
    defaultExecutable: () => "copilot",
  },
  cursor: {
    // Cursor runs via `@cursor/sdk` inside an isolated Node worker subprocess.
    create: (_executable, runtime) =>
      new CursorHarnessDriver({
        nodeExecutable: runtime.nodeExecutable,
        runtimeCacheDirectory: runtime.runtimeCacheDirectory,
      }),
  },
  grok: {
    create: (executable) => new GrokHarnessDriver({ executable }),
    defaultExecutable: installedGrokExecutable,
  },
  muse: {
    create: (executable) => new MuseHarnessDriver({ executable }),
    defaultExecutable: installedMuseExecutable,
  },
  opencode: {
    create: (executable, runtime) =>
      new OpencodeHarnessDriver({
        executable,
        declineWebSearch: runtime.cloudComputer === true,
        ...(runtime.modelServerHome ? { modelServerHome: runtime.modelServerHome } : {}),
      }),
    defaultExecutable: packagedOpencodeExecutable,
  },
  pi: {
    // Pi's executable is a script, so the interpreter is half of the launch.
    create: (executable, runtime) =>
      new PiHarnessDriver({
        executable,
        nodeExecutable: runtime.nodeExecutable,
        ...(runtime.modelServerHome ? { modelServerHome: runtime.modelServerHome } : {}),
      }),
    defaultExecutable: packagedPiExecutable,
  },
};
