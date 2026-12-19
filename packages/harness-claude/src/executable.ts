import { posix, win32 } from "node:path";
import { meetsMinimumVersion, runSupervisedCommand } from "@opensteer/harness";
import {
  hostCommandPlatform,
  nodeCommandProbes,
  resolveCommand,
  type CommandPlatform,
  type CommandProbes,
} from "@opensteer/shared/command";
import { MINIMUM_CLAUDE_CODE_VERSION } from "./config.js";
export const claudeInstallGuidance =
  "Install Claude Code from https://code.claude.com/docs/en/setup. Opensteer finds it within a minute; if it doesn't, restart Opensteer.";

const windowsShimReadLimitBytes = 8 * 1_024;
const jsScriptExtensionPattern = /\.(?:m|c)?js$/iu;
const cmdNativeShimPattern = /^@"%~dp0\\([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$/mu;
const cmdNpmNativeShimPattern = /^"%dp0%\\([^"%\r\n]+\.exe)"[ \t]+%\*[ \t]*\r?$/mu;
const cmdNodeScriptShimPattern = /"%_prog%"[ \t]+"%dp0%\\([^"%\r\n]+\.(?:m|c)?js)"[ \t]+%\*/iu;
const cmdGenericTargetShimPattern = /"%~?dp0\\([^"%\r\n]+\.(?:exe|(?:m|c)?js))"[ \t]+%\*/iu;
const ps1ShimTargetPattern =
  /&[ \t]+(?:"[^"\r\n]*"[ \t]+)?"(?:\$basedir|\$PSScriptRoot)[\\/]([^"$\r\n]+\.(?:exe|(?:m|c)?js))"/iu;

const windowsShimFallbackEntries: readonly (readonly string[])[] = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
];

function isTrustedClaudeShimTarget(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  if (jsScriptExtensionPattern.test(lower)) return true;
  return (
    lower.endsWith("\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe") ||
    lower.endsWith("\\claude.exe")
  );
}

/**
 * Extracts the target executable or JavaScript entrypoint referenced inside a
 * Windows npm/pnpm/yarn `.cmd`, `.bat`, or `.ps1` launcher shim.
 */
export function parseWindowsClaudeShimTarget(
  shimPath: string,
  content: string,
): string | undefined {
  const directory = win32.dirname(shimPath);
  const extension = win32.extname(shimPath).toLowerCase();
  if (extension === ".ps1") {
    const match = ps1ShimTargetPattern.exec(content)?.[1];
    if (!match) return undefined;
    const candidate = win32.join(directory, match.replaceAll("/", "\\"));
    return isTrustedClaudeShimTarget(candidate) ? candidate : undefined;
  }
  const nativeMatch =
    cmdNativeShimPattern.exec(content)?.[1] ?? cmdNpmNativeShimPattern.exec(content)?.[1];
  if (nativeMatch) {
    const candidate = win32.join(directory, nativeMatch);
    return isTrustedClaudeShimTarget(candidate) ? candidate : undefined;
  }
  const scriptMatch =
    cmdNodeScriptShimPattern.exec(content)?.[1] ?? cmdGenericTargetShimPattern.exec(content)?.[1];
  if (!scriptMatch) return undefined;
  const candidate = win32.join(directory, scriptMatch);
  return isTrustedClaudeShimTarget(candidate) ? candidate : undefined;
}

function readWindowsShimTarget(shimPath: string, probes: CommandProbes): string | undefined {
  const bytes = probes.readStart(shimPath, windowsShimReadLimitBytes);
  if (!bytes || bytes.length === 0) return undefined;
  const content = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return parseWindowsClaudeShimTarget(shimPath, content);
}

/**
 * The Runner supplies its login-shell environment; never consult an SDK
 * platform package. npm/pnpm/yarn Windows launchers are `.cmd`/`.bat`/`.ps1`
 * shims that the Claude Agent SDK cannot spawn directly, so parse the shim
 * target first and fall back to the known Claude Code package entries beside it.
 */
export function resolveClaudeExecutable(
  executable = "claude",
  environment: NodeJS.ProcessEnv = process.env,
  platform: CommandPlatform = hostCommandPlatform(),
  probes: CommandProbes = nodeCommandProbes,
): string | undefined {
  // A legacy JavaScript CLI runs through Node, so it needs no execute permission.
  const absolute = (platform === "win32" ? win32 : posix).isAbsolute(executable);
  if (absolute && jsScriptExtensionPattern.test(executable))
    return probes.isFile(executable) ? executable : undefined;
  const resolved = resolveCommand(executable, {
    cwd: process.cwd(),
    environment,
    platform,
    probes,
  });
  if (!resolved || resolved.kind === "native") return resolved?.path;
  const parsedTarget = readWindowsShimTarget(resolved.path, probes);
  if (parsedTarget && probes.isFile(parsedTarget)) return parsedTarget;
  const directory = win32.dirname(resolved.path);
  for (const entry of windowsShimFallbackEntries) {
    const candidate = win32.join(directory, ...entry);
    if (probes.isFile(candidate)) return candidate;
  }
  return undefined;
}

export type ClaudeExecutableInspection =
  | {
      readonly status: "available";
      readonly executable: string;
      readonly version: string;
      readonly detail?: never;
    }
  | { readonly status: "unavailable" | "unsupported"; readonly detail: string };

export async function inspectClaudeExecutable(
  executable: string,
  environment: NodeJS.ProcessEnv,
  nodeExecutable: string = process.execPath,
): Promise<ClaudeExecutableInspection> {
  const resolved = resolveClaudeExecutable(executable, environment);
  if (!resolved) return { status: "unavailable", detail: claudeInstallGuidance };
  try {
    // The SDK also runs legacy JavaScript CLIs through Node; auth uses the same target.
    const script = jsScriptExtensionPattern.test(resolved);
    const stdout = await claudeVersionOutput(
      script ? nodeExecutable : resolved,
      script ? [resolved, "--version"] : ["--version"],
      environment,
    );
    const version = /^(\d+\.\d+\.\d+)(?:\s|$)/u.exec(stdout.trim())?.[1];
    if (!version || !meetsMinimumVersion(version, MINIMUM_CLAUDE_CODE_VERSION)) {
      return {
        status: "unsupported" as const,
        detail: `Claude Code ${version ?? stdout.trim()} is older than Opensteer supports; update it to ${MINIMUM_CLAUDE_CODE_VERSION} or newer`,
      };
    }
    return {
      status: "available",
      executable: resolved,
      version,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return { status: "unavailable", detail: claudeInstallGuidance };
    return {
      status: "unavailable",
      detail: `Claude Code could not start: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const versionTimeoutMs = 10_000;

/** `--version` under the process supervisor, which ends the whole tree on timeout. */
async function claudeVersionOutput(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<string> {
  const { code, signal, stderr, stdout } = await runSupervisedCommand({
    args,
    cwd: process.cwd(),
    environment: Object.fromEntries(
      Object.entries(environment).filter((entry): entry is [string, string] => !!entry[1]),
    ),
    executable,
    maxOutputBytes: 64 * 1_024,
    timeoutMs: versionTimeoutMs,
  });
  if (code !== 0) {
    const detail = stderr.trim().slice(-1_024);
    throw new Error(
      `--version exited with ${signal ?? `code ${code}`}${detail ? `: ${detail}` : ""}`,
    );
  }
  return stdout;
}
