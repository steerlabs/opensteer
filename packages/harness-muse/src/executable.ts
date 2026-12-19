import {
  hostCommandPlatform,
  nodeCommandProbes,
  resolveCommand,
  type CommandPlatform,
  type CommandProbes,
} from "@opensteer/shared/command";
import { homedir } from "node:os";
import { posix } from "node:path";

export interface ResolveMuseExecutableOptions {
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly platform?: CommandPlatform;
  readonly probes?: CommandProbes;
}

/** The documented per-user location written by Muse Code's POSIX installer. */
export function defaultLocalMuseExecutable(home: string = homedir()): string {
  return posix.join(home, ".local", "bin", "muse");
}

/**
 * Resolves the Muse Code executable for launch.
 *
 * On Windows, `muse` is resolved from `PATH` / `PATHEXT`.
 * On POSIX, checks `PATH` as well as the documented `~/.local/bin/muse` installer location so
 * installations from Homebrew, Nix, Cargo, or custom `PATH` entries work without hardcoding
 * `~/.local/bin/muse`.
 */
export function resolveMuseExecutable(
  executable: string,
  options: ResolveMuseExecutableOptions = {},
): string {
  const platform = options.platform ?? hostCommandPlatform();
  const environment = options.environment ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const probes = options.probes ?? nodeCommandProbes;

  const direct = resolveCommand(executable, { cwd, environment, platform, probes });
  if (direct) return direct.path;

  if (platform !== "win32") {
    const localDefault = defaultLocalMuseExecutable(
      options.home ?? (environment.HOME?.trim() || undefined),
    );
    if (executable === "muse" && probes.isExecutable(localDefault)) {
      return localDefault;
    }
    if (executable === localDefault) {
      const onPath = resolveCommand("muse", { cwd, environment, platform, probes });
      if (onPath) return onPath.path;
    }
  }

  return executable;
}

/**
 * Default executable reported when no distribution override is configured.
 *
 * On Windows returns `"muse"` (resolved via `PATH` + `PATHEXT` at launch).
 * On POSIX checks `PATH` first, then `~/.local/bin/muse`, and falls back to `"muse"` so runtime
 * launches using a login-shell `PATH` can still discover it.
 */
export function installedMuseExecutable(
  platform: NodeJS.Platform = process.platform,
  options: Omit<ResolveMuseExecutableOptions, "platform"> = {},
): string {
  if (platform === "win32") return "muse";
  const commandPlatform: CommandPlatform = platform === "darwin" ? "darwin" : "linux";
  const resolved = resolveMuseExecutable("muse", {
    ...options,
    platform: commandPlatform,
  });
  return resolved;
}
