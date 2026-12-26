import { codexCliVersion } from "@opensteer/harness-codex";
import { release } from "node:os";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { harnessCatalog } from "@opensteer/core";
import type { InstalledEngineUpdateFacts, ResolvedEngineInstall } from "@opensteer/harness";
import { selectEnvironment } from "@opensteer/shared/userEnvironment";

/** Every catalog engine a person can install themselves, as its own runtime or beside shipped bytes. */
type InstalledEngineKind = Extract<
  (typeof harnessCatalog)[number],
  { readonly runtime: { readonly shape: "installed" } } | { readonly installed: object }
>["kind"];

// The native Claude updater uses the computer's channel, which may trail npm.
// Managed settings and ordered policy drop-ins override the user's settings.
export async function claudeUpdateChannel(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  signal: AbortSignal,
) {
  const managed =
    platform === "win32"
      ? join(
          environment.ProgramFiles || environment.PROGRAMFILES || "C:\\Program Files",
          "ClaudeCode",
        )
      : platform === "darwin"
        ? "/Library/Application Support/ClaudeCode"
        : "/etc/claude-code";
  const dropIns = join(managed, "managed-settings.d");
  const home = environment.USERPROFILE || environment.HOME;
  const config = environment.CLAUDE_CONFIG_DIR || (home && join(home, ".claude"));
  const names = await readdir(dropIns).catch(() => []);
  const files = [
    ...names
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .reverse()
      .map((name) => join(dropIns, name)),
    join(managed, "managed-settings.json"),
    ...(config ? [join(config, "settings.json")] : []),
  ];
  for (const path of files) {
    signal.throwIfAborted();
    try {
      const settings: unknown = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
      if (
        settings &&
        typeof settings === "object" &&
        "autoUpdatesChannel" in settings &&
        (settings.autoUpdatesChannel === "stable" || settings.autoUpdatesChannel === "latest")
      )
        return settings.autoUpdatesChannel;
    } catch {
      // The file is optional and may be absent on a personal computer.
    }
  }
  return "latest";
}

/**
 * Installation-specific facts only; ownership policy lives in the shared
 * resolver and the minimum version in the catalog. Keyed exhaustively, so an
 * installed engine without facts is a compile error rather than an engine the
 * Runner never locates.
 */
export const installedEngineUpdateFacts: Record<
  InstalledEngineKind,
  Omit<InstalledEngineUpdateFacts, "minimumVersion">
> = {
  kiro: {
    executableName: "Kiro CLI",
    version: { args: ["--version"], pattern: /(?:^|\s)(\d+\.\d+\.\d+)/m },
  },
  fx: {
    executableName: "fx",
    // Newer fx releases require macOS 15 (Darwin 24).
    ...(process.platform === "darwin" && Number.parseInt(release(), 10) < 24
      ? {}
      : {
          homebrew: { formula: "fx-agent" },
          native: {
            realPathEndsWith: "/.local/bin/fx",
            realPathIncludes: ["/.fx/bin/"],
            updateArgs: ["upgrade"],
            release: { url: "https://releases.fx.sh/latest.txt" },
          },
        }),
    version: { args: ["--version"], pattern: /(?:^|\s)v?(\d+\.\d+\.\d+)/m },
  },
  claude: {
    executableName: "Claude Code",
    homebrew: { cask: "claude-code" },
    native: {
      realPathIncludes: ["/claude/versions/"],
      realPathEndsWith: "/.local/bin/claude.exe",
      environmentVariables: ["CLAUDE_CONFIG_DIR"],
      release: {
        url: async (environment, platform, signal) => {
          const channel = await claudeUpdateChannel(environment, platform, signal);
          return `https://downloads.claude.ai/claude-code-releases/${channel}`;
        },
      },
      updateArgs: ["update"],
    },
    packageName: "@anthropic-ai/claude-code",
    version: { args: ["--version"], pattern: /(?:^|\s)(\d+\.\d+\.\d+)(?:\s|$)/m },
  },
  codex: {
    executableName: "Codex",
    homebrew: { cask: "codex" },
    native: {
      realPathIncludes: ["/.codex/packages/standalone/", "/programs/openai/codex/bin/"],
      release: {
        url: "https://registry.npmjs.org/@openai%2fcodex/latest",
        versionField: "version",
      },
      updateArgs: ["update"],
    },
    packageName: "@openai/codex",
    version: codexCliVersion,
  },
  copilot: {
    executableName: "GitHub Copilot CLI",
    homebrew: { cask: "copilot-cli" },
    native: {
      realPathEndsWith: "/.local/bin/copilot",
      release: {
        url: "https://registry.npmjs.org/@github%2fcopilot/latest",
        versionField: "version",
      },
      // Copilot can have downloaded a newer version beside the binary. Without the flag that one
      // runs, finds nothing to update, and leaves the binary Opensteer starts as it is.
      updateArgs: ["--no-auto-update", "update"],
    },
    packageName: "@github/copilot",
    version: {
      args: ["--no-auto-update", "--version"],
      pattern: /GitHub Copilot CLI (\d+\.\d+\.\d+)/m,
    },
  },
  grok: {
    executableName: "Grok",
    homebrew: { cask: "grok-build" },
    native: { realPathIncludes: ["/.grok/bin/"], updateArgs: ["update"] },
    packageName: "@xai-official/grok",
    // npm 12 refuses the package's install script unless it is named here.
    updateEnvironment: { npm_config_allow_scripts: "@xai-official/grok" },
    version: { args: ["--version"], pattern: /^grok\s+(\d+\.\d+\.\d+)/m },
  },
  muse: {
    comparison: "revision",
    executableName: "Muse Code",
    latest: {
      channelEnvironment: "MUSE_CHANNEL",
      channels: { canary: "muse-canary", stable: "muse-stable" },
      defaultChannel: "stable",
      kind: "channel-manifest",
      url: "https://api.meta.ai/muse-code/channels/{channel}",
      versionField: "version",
    },
    // Muse's launcher updates itself synchronously when asked to on any
    // invocation; `--version` is the cheapest one.
    native: {
      launcherFile: { contains: ["muse-code/launcher-", "MUSE_SYNC_UPDATE"], maxBytes: 128 * 1024 },
      updateArgs: ["--version"],
    },
    updateEnvironment: {
      MUSE_NO_AUTO_UPDATE: "0",
      MUSE_SYNC_UPDATE: "1",
      MUSE_UPDATE_INTERVAL_SECONDS: "0",
    },
    version: { args: ["--version"], pattern: /\((\d+\.\d+\.\d+(?:-R[\d.]+)?)\)/m },
  },
};

const installEnvironmentVariables = [
  "ALL_PROXY",
  "APPDATA",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "LANG",
  "LOCALAPPDATA",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "PATH",
  "PATHEXT",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "USERPROFILE",
  "XDG_BIN_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const officialNativeInstallers: Partial<
  Record<
    InstalledEngineKind,
    {
      readonly posix?: {
        readonly manualCommand: string;
        readonly shell: "/bin/bash" | "/bin/sh";
        readonly url: string;
      };
      readonly win32?: { readonly command: string };
    }
  >
> = {
  claude: {
    posix: {
      manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      shell: "/bin/bash",
      url: "https://claude.ai/install.sh",
    },
    win32: { command: "irm https://claude.ai/install.ps1 | iex" },
  },
  codex: {
    posix: {
      manualCommand: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
      shell: "/bin/sh",
      url: "https://chatgpt.com/codex/install.sh",
    },
    win32: { command: "irm https://chatgpt.com/codex/install.ps1 | iex" },
  },
  copilot: {
    posix: {
      manualCommand: "curl -fsSL https://gh.io/copilot-install | bash",
      shell: "/bin/bash",
      url: "https://gh.io/copilot-install",
    },
  },
};

function posixInstallerScript(url: string, shell: "/bin/bash" | "/bin/sh"): string {
  // Download before executing rather than piping `curl | sh`, which exits 0 on
  // curl failure in POSIX shells without pipefail.
  return `tmp="$(mktemp)" && trap 'rm -f "$tmp"' EXIT && curl -fsSL '${url}' -o "$tmp" && ${shell} "$tmp"`;
}

/**
 * Resolves how this Runner can install a missing CLI in place using the
 * vendor's official installer, or reports `manual` where no official
 * non-interactive installer is declared for this platform.
 */
export function resolveInstalledEngineInstall(
  kind: InstalledEngineKind,
  options?: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  },
): ResolvedEngineInstall {
  const platform = options?.platform ?? process.platform;
  const environment = selectEnvironment(
    options?.environment ?? process.env,
    installEnvironmentVariables,
    platform,
  );
  const spec = officialNativeInstallers[kind];
  const extraEnvironment = kind === "codex" ? { CODEX_NON_INTERACTIVE: "1" } : {};
  if (platform === "win32" && spec?.win32) {
    return {
      descriptor: { manualCommand: spec.win32.command, status: "available" },
      plan: {
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", spec.win32.command],
        environment: { ...environment, ...extraEnvironment },
        executable: "powershell.exe",
        manualCommand: spec.win32.command,
        serializationKey: `install:${kind}`,
      },
    };
  }
  if ((platform === "darwin" || platform === "linux") && spec?.posix) {
    return {
      descriptor: { manualCommand: spec.posix.manualCommand, status: "available" },
      plan: {
        args: ["-lc", posixInstallerScript(spec.posix.url, spec.posix.shell)],
        environment: { ...environment, ...extraEnvironment },
        executable: spec.posix.shell,
        manualCommand: spec.posix.manualCommand,
        serializationKey: `install:${kind}`,
      },
    };
  }
  return {
    descriptor: {
      detail: `Install ${installedEngineUpdateFacts[kind].executableName} from its website.`,
      status: "manual",
    },
  };
}
