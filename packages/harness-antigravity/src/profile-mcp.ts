import {
  isOpensteerMcpServer,
  type AcpInspectionSnapshot,
  type AcpMcpServer,
} from "@opensteer/harness-acp";
import { delay } from "@opensteer/shared/delay";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { antigravityEagerMcpMinVersion, isCompatibleAntigravityVersion } from "./release.js";

const pluginManifestCandidates = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;

const McpConfigSchema = z.object({
  mcpServers: z.record(
    z.string(),
    z.object({
      disabled: z.boolean().optional(),
    }),
  ),
});

const ProfileConfigSchema = z.object({
  plugins: z
    .record(
      z.string(),
      z.object({
        enabled: z.boolean().optional(),
      }),
    )
    .optional(),
});

const PluginManifestSchema = z.object({
  disabled: z.boolean().optional(),
});

const McpServerStatesSchema = z.object({
  states: z
    .array(
      z.object({
        spec: z.object({ serverName: z.string() }),
        status: z.string(),
      }),
    )
    .optional(),
});

const settledMcpServerStatuses = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);

const httpPortLogPattern =
  /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/mu;

/** Default poll schedule matching T3 Code's `antigravityProfileMcpPollSchedule`. */
export const antigravityProfileMcpPollScheduleMs: readonly number[] = [25, 50, 75, 100, 125, 125];
const steadyPollIntervalMs = 250;
const defaultProfileMcpWaitTimeoutMs = 10_000;

function stripBom(content: string): string {
  return content.replace(/^\uFEFF/u, "");
}

async function readJsonFile(filePath: string): Promise<unknown> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(stripBom(raw)) as unknown;
  } catch {
    return undefined;
  }
}

async function readEnabledMcpNames(filePath: string): Promise<string[]> {
  const parsed = McpConfigSchema.safeParse(await readJsonFile(filePath));
  if (!parsed.success) return [];
  return Object.entries(parsed.data.mcpServers)
    .filter(([, entry]) => entry.disabled !== true)
    .map(([name]) => name);
}

async function isAntigravityPluginLoaded(
  pluginDirectory: string,
  enabledOverride: boolean | undefined,
): Promise<boolean> {
  if (enabledOverride === false) return false;
  for (const segments of pluginManifestCandidates) {
    const raw = await readJsonFile(join(pluginDirectory, ...segments));
    if (raw === undefined) continue;
    const parsed = PluginManifestSchema.safeParse(raw);
    return parsed.success && (parsed.data.disabled !== true || enabledOverride === true);
  }
  return false;
}

/**
 * Lists the MCP server names Antigravity will load from the profile's own
 * `config/mcp_config.json` and enabled `config/plugins/<plugin>/mcp_config.json`
 * manifests, so Opensteer can avoid sending duplicate definitions and wait for
 * them to initialize before the first prompt.
 */
export async function readAntigravityProfileMcpNames(
  profileDirectory: string | undefined,
): Promise<readonly string[]> {
  if (!profileDirectory) return [];
  const configDir = join(profileDirectory, "config");
  const names = new Set<string>(await readEnabledMcpNames(join(configDir, "mcp_config.json")));

  const pluginsDir = join(configDir, "plugins");
  let entries: string[];
  try {
    entries = (await readdir(pluginsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [...names];
  }
  if (entries.length === 0) return [...names];

  const profileConfig = ProfileConfigSchema.safeParse(
    await readJsonFile(join(configDir, "config.json")),
  );
  const pluginSettings = profileConfig.success ? profileConfig.data.plugins : undefined;

  for (const pluginName of entries) {
    const pluginDirectory = join(pluginsDir, pluginName);
    if (
      !(await isAntigravityPluginLoaded(pluginDirectory, pluginSettings?.[pluginName]?.enabled))
    ) {
      continue;
    }
    for (const serverName of await readEnabledMcpNames(join(pluginDirectory, "mcp_config.json"))) {
      names.add(`${pluginName}_${serverName}`);
    }
  }
  return [...names];
}

/** Drops session MCP servers already declared in Antigravity's profile config. */
export function filterDuplicateProfileMcpServers(
  servers: readonly AcpMcpServer[],
  profileMcpNames: readonly string[],
): readonly AcpMcpServer[] {
  if (profileMcpNames.length === 0) return servers;
  const existing = new Set(profileMcpNames);
  return servers.filter((server) => !existing.has(server.name));
}

/**
 * Attaches `_meta.antigravity.eagerMcpServers` on releases `>= 1.5.26` so
 * Opensteer's MCP server tools are loaded eagerly before the first prompt.
 */
export function antigravitySessionMetadata(
  inspection: Pick<AcpInspectionSnapshot, "agentInfo">,
  servers: readonly AcpMcpServer[],
): Readonly<Record<string, unknown>> | undefined {
  if (
    !isCompatibleAntigravityVersion(inspection.agentInfo?.version, antigravityEagerMcpMinVersion)
  ) {
    return undefined;
  }
  const eagerMcpServers = servers
    .filter((server) => isOpensteerMcpServer(server.name))
    .map((server) => server.name);
  if (eagerMcpServers.length === 0) return undefined;
  return { antigravity: { eagerMcpServers } };
}

/** Extracts the language server HTTP port from an Antigravity ACP server log. */
export function parseAntigravityHttpPortFromLog(logContent: string): number | undefined {
  const match = httpPortLogPattern.exec(logContent);
  if (!match?.[1]) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

/**
 * Waits up to `timeoutMs` (default 10s) for all profile-configured MCP servers
 * to finish initializing via Antigravity's local `GetMcpServerStates` RPC.
 * Never throws: if the log file or HTTP endpoint is unavailable, returns cleanly
 * so the turn can proceed.
 */
export async function waitForAntigravityProfileMcpServers(options: {
  readonly expectedServerNames?: readonly string[];
  readonly fetch?: typeof fetch;
  readonly logFile: string | undefined;
  readonly pollScheduleMs?: readonly number[];
  readonly profileDirectory: string | undefined;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<boolean> {
  if (!options.logFile || !options.profileDirectory) return true;
  const expected =
    options.expectedServerNames ?? (await readAntigravityProfileMcpNames(options.profileDirectory));
  if (expected.length === 0) return true;
  if (options.signal?.aborted) return false;

  const timeoutMs = options.timeoutMs ?? defaultProfileMcpWaitTimeoutMs;
  const schedule = options.pollScheduleMs ?? antigravityProfileMcpPollScheduleMs;
  const request = options.fetch ?? fetch;
  const deadline = Date.now() + timeoutMs;

  let port: number | undefined;
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) return false;
    if (port === undefined) {
      const logContent = await readFile(options.logFile, "utf8").catch(() => undefined);
      if (logContent) port = parseAntigravityHttpPortFromLog(logContent);
    }

    if (port !== undefined) {
      try {
        const remainingMs = Math.max(1, deadline - Date.now());
        const signals = [AbortSignal.timeout(Math.min(remainingMs, 2_000))];
        if (options.signal) signals.push(options.signal);
        const response = await request(
          `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`,
          {
            body: "{}",
            headers: {
              "Connect-Protocol-Version": "1",
              "Content-Type": "application/json",
            },
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any(signals),
          },
        );
        if (!response.ok) {
          // Endpoint rejected the request: don't block the turn.
          return false;
        }
        const parsed = McpServerStatesSchema.safeParse(await response.json());
        if (!parsed.success) return false;
        const settled = new Set(
          (parsed.data.states ?? [])
            .filter((entry) => settledMcpServerStatuses.has(entry.status))
            .map((entry) => entry.spec.serverName),
        );
        if (expected.every((name) => settled.has(name))) {
          return true;
        }
      } catch {
        if (options.signal?.aborted) return false;
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const waitMs = Math.min(remaining, schedule[attempt] ?? steadyPollIntervalMs);
    await delay(waitMs, options.signal).catch(() => undefined);
    if (options.signal?.aborted) return false;
  }
}
