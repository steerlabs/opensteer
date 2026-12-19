import { ensurePrivateDirectory, setFileMode } from "@opensteer/shared/privateFiles";
import { access, copyFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import type { HarnessProviderState } from "@opensteer/harness";
import type { AntigravityHarnessConfig, AntigravityAuthMethod } from "./config.js";
import type { PreparedAntigravityRuntime } from "./runtime.js";

export const antigravityBrowserMarker = "__OPENSTEER_ANTIGRAVITY_AUTH_URL__";
export const antigravityAuthStdoutPrefix =
  "Open the following link to authenticate the ACP server: ";

const removedEnvironmentKeys = new Set([
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "ANTIGRAVITY_HARNESS_PATH",
  "BROWSER",
  "CHROME_CRASHPAD_PIPE_NAME",
  "CLOUDSDK_CORE_PROJECT",
  "ELECTRON_RUN_AS_NODE",
  "GCLOUD_PROJECT",
  "GEMINI_API_KEY",
  "GEMINI_HOME",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "PYTHONUNBUFFERED",
]);

const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${antigravityBrowserMarker}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * The command `BROWSER` names: a Node one-liner that reports the sign-in link
 * on stderr instead of opening a browser on the Runner's computer. The CLI
 * splits the value like a shell, where a backslash escapes, so Windows paths
 * use forward slashes; a path-list separator would split it into two commands.
 */
export function antigravityBrowserCommand(
  nodeExecutable: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const helper = platform === "win32" ? nodeExecutable.replaceAll("\\", "/") : nodeExecutable;
  const command = [helper, "-e", browserHelperSource, "--", "%s"]
    .map(quoteBrowserArgument)
    .join(" ");
  const pathListSeparator = platform === "win32" ? ";" : ":";
  if (/[\r\n\0]/u.test(helper) || helper.includes("%s") || command.includes(pathListSeparator)) {
    throw new Error(
      "The Opensteer runtime path cannot be used to suppress Antigravity browser launches",
    );
  }
  return command;
}

/**
 * Sets a variable once. Windows treats variable names case-insensitively, so an
 * inherited alias such as `UserProfile` would otherwise survive beside it.
 */
function setVariable(
  environment: Record<string, string>,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  if (platform === "win32") {
    for (const existing of Object.keys(environment)) {
      if (existing !== key && existing.toUpperCase() === key.toUpperCase()) {
        delete environment[existing];
      }
    }
  }
  environment[key] = value;
}

/** Home and per-user data folders pointed into `directory`, for every platform's lookups. */
function isolatedHomeVariables(
  directory: string,
  platform: NodeJS.Platform,
): Readonly<Record<string, string>> {
  return {
    CLOUDSDK_CONFIG: join(directory, "gcloud"),
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_DATA_HOME: join(directory, "data"),
    ...(platform === "win32"
      ? {
          APPDATA: join(directory, "AppData", "Roaming"),
          LOCALAPPDATA: join(directory, "AppData", "Local"),
          USERPROFILE: directory,
        }
      : {}),
  };
}

export interface AntigravityProfile {
  readonly acpDirectory: string;
  readonly browserCommand: string;
  readonly cliTokenPath: string;
  readonly geminiHome: string;
  readonly tokenPath: string;
}

export interface AntigravityLaunch {
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly profile: AntigravityProfile;
}

async function systemCaBundle(
  environment: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  for (const candidate of [
    environment.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (!candidate || !candidate.startsWith("/")) continue;
    try {
      await access(candidate, constants.R_OK);
      return candidate;
    } catch {
      // Try the next system location.
    }
  }
  return undefined;
}

export async function prepareAntigravityLaunch(input: {
  readonly apiKey?: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly baseEnvironment: Readonly<Record<string, string>>;
  readonly config: AntigravityHarnessConfig;
  readonly isolateHome?: boolean;
  /** Optional ACP server log path passed via `--log-file` (used for profile MCP readiness checks). */
  readonly logFile?: string;
  readonly nodeExecutable: string;
  /** Defaults to this computer; tests name another to check its environment. */
  readonly platform?: NodeJS.Platform;
  readonly providerState: HarnessProviderState;
  readonly runtime: Pick<PreparedAntigravityRuntime, "executable">;
}): Promise<AntigravityLaunch> {
  const platform = input.platform ?? process.platform;
  if (input.providerState.kind !== "isolated" || !input.providerState.providerHomeDirectory) {
    throw new Error("Antigravity requires an isolated account profile");
  }
  const geminiHome = resolve(input.providerState.providerHomeDirectory);
  const acpDirectory = join(geminiHome, "antigravity-acp");
  await ensurePrivateDirectory(geminiHome, "Antigravity profile must be a real directory");
  await ensurePrivateDirectory(acpDirectory, "Antigravity state must be a real directory");
  const gcp = {
    ...(input.config.gcpProject ? { project: input.config.gcpProject } : {}),
    ...(input.config.gcpLocation ? { location: input.config.gcpLocation } : {}),
  };
  await writeFile(
    join(acpDirectory, "settings.json"),
    `${JSON.stringify({
      auth: { type: input.authMethod },
      ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
    })}\n`,
    { mode: 0o600 },
  );

  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.baseEnvironment)) {
    const upper = key.toUpperCase();
    if (!removedEnvironmentKeys.has(upper) && !upper.startsWith("AGY_ACP_")) {
      environment[key] = value;
    }
  }
  const set = (key: string, value: string) => {
    setVariable(environment, key, value, platform);
  };
  if (input.isolateHome) {
    // A launch that must read no person's files (verifying a release) gets a
    // private home and per-user data folders: HOME and XDG on POSIX,
    // USERPROFILE and AppData on Windows.
    const strippedHome = resolve(input.providerState.privateStateRoot, "antigravity-stripped-home");
    await ensurePrivateDirectory(
      strippedHome,
      "Antigravity stripped home must be a real directory",
    );
    for (const [key, value] of Object.entries(isolatedHomeVariables(strippedHome, platform))) {
      set(key, value);
    }
  }
  if (input.authMethod === "gemini-api-key" && input.apiKey) {
    set("GEMINI_API_KEY", input.apiKey);
  } else if (input.authMethod === "agent-platform" && input.apiKey) {
    set("GOOGLE_API_KEY", input.apiKey);
  }
  const browserCommand = antigravityBrowserCommand(input.nodeExecutable, platform);
  // Antigravity 1.5 stores personal OAuth in the shared OS keyring (Keychain, Secret
  // Service, Credential Manager) unless it sees SSH_CONNECTION, in which case it
  // isolates credentials per profile at `antigravity-acp/antigravity-oauth-token`.
  if (input.authMethod === "oauth-personal") {
    set("SSH_CONNECTION", input.baseEnvironment.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0");
  }
  set("AGY_ACP_FORCE_FILE_STORAGE", "1");
  // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
  set("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
  set("BROWSER", browserCommand);
  set("ELECTRON_RUN_AS_NODE", "1");
  set("GEMINI_HOME", geminiHome);
  set("PYTHONUNBUFFERED", "1");
  if (platform === "linux" && !environment.SSL_CERT_FILE && !environment.SSL_CERT_DIR) {
    const caBundle = await systemCaBundle(input.baseEnvironment);
    if (caBundle) set("SSL_CERT_FILE", caBundle);
  }
  return {
    args: [
      "acp",
      "--gemini-dir",
      geminiHome,
      "--app-data-dir",
      "antigravity-acp",
      ...(input.logFile ? ["--log-file", input.logFile] : []),
    ],
    environment,
    executable: input.runtime.executable,
    profile: {
      acpDirectory,
      browserCommand,
      cliTokenPath: join(acpDirectory, "antigravity-oauth-token"),
      geminiHome,
      tokenPath: join(acpDirectory, "acp_token.json"),
    },
  };
}

export async function prepareAntigravityTitleLaunch(
  input: Parameters<typeof prepareAntigravityLaunch>[0] & { readonly directory: string },
): Promise<AntigravityLaunch> {
  const profileDirectory = join(input.directory, "home");
  const platform = input.platform ?? process.platform;
  const baseEnvironment = { ...input.baseEnvironment };
  for (const [key, value] of Object.entries(isolatedHomeVariables(input.directory, platform))) {
    setVariable(baseEnvironment, key, value, platform);
  }
  const launch = await prepareAntigravityLaunch({
    ...input,
    baseEnvironment,
    providerState: {
      ...input.providerState,
      privateStateRoot: input.directory,
      providerHomeDirectory: profileDirectory,
      store: { directory: profileDirectory, id: input.providerState.store.id },
    },
  });
  const authenticationFiles =
    input.authMethod === "oauth-personal"
      ? ["antigravity-oauth-token", "acp_token.json"]
      : input.authMethod === "oauth-business"
        ? ["acp_business_token.json", "antigravity-oauth-token"]
        : [];
  if (authenticationFiles.length > 0 && input.providerState.providerHomeDirectory) {
    for (const authenticationFile of authenticationFiles) {
      try {
        await copyFile(
          join(input.providerState.providerHomeDirectory, "antigravity-acp", authenticationFile),
          join(launch.profile.acpDirectory, authenticationFile),
        );
        await setFileMode(join(launch.profile.acpDirectory, authenticationFile), 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return launch;
}
