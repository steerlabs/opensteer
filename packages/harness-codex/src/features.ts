import { realpathSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpensteerError } from "@opensteer/core";
import { runSupervisedCommand, type HarnessProviderState } from "@opensteer/harness";
import { selectEnvironment } from "@opensteer/shared/userEnvironment";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import type { CodexLaunch } from "./codex-driver.js";
import type { CodexStdioClient } from "./process.js";
import { protocolError, requireObject, requireString } from "./protocol.js";

/**
 * The Codex features a Run on the shipped binary has on. Every other feature
 * that executable lists is turned off, so a pin bump that adds a feature, or
 * turns one on by default, changes nothing until it is named here and qualified.
 */
export const codexApprovedFeatures: ReadonlySet<string> = new Set([
  // Since Codex 0.154.0 the model's `exec` tool runs inside the code-mode host,
  // so turning it off would turn off every command.
  "code_mode_host",
  "compaction_image_budget",
  "content_item_kinds",
  // Stable and on since Codex 0.178.0, and only managed requirements may turn
  // it off: neither a flag, `-c` nor config.toml does. It governs updates to
  // the background daemon's package, which a Run never starts
  // (`daemon_auto_start` stays off); a `--stdio` app-server spawns no daemon,
  // no updater and no daemon package with it on.
  "daemon_updates",
  "enable_request_compression",
  // Codex honours a turn's service tier only with this on. A turn names the
  // tier its model selection chose, and clears a previous tier otherwise.
  "fast_mode",
  "guardian_reuse_parent_compaction",
  // Codex saves generated images locally; Opensteer delivers their file references.
  "image_generation",
  "in_app_chat",
  "in_app_dictation",
  "in_app_local_automation",
  "mentions_v2",
  // Opensteer leaves Run-local worker scheduling to Codex. Only the current
  // collaboration contract is exposed; the older `multi_agent` tool set is not.
  "multi_agent_v2",
  "shell_snapshot",
  "shell_tool",
  "sleep_tool",
  "system_proxy_fallback",
  "tool_call_mcp_elicitation",
  "unbounded_connection_retries",
  "unified_exec",
  "unified_exec_tty",
  "view_image",
  "worktrees",
]);

/**
 * Features a Run on the person's own installed Codex CLI depends on. Every
 * other non-blocked flag follows the installed binary's own defaults so CLI
 * updates that add or lock stable flags (for example `daemon_updates`) never
 * break ambient Runs.
 */
export const codexRequiredFeatures: ReadonlySet<string> = new Set([
  // Since Codex 0.154.0 the model's `exec` tool runs inside the code-mode host.
  "code_mode_host",
  // Honours per-turn service tier overrides.
  "fast_mode",
  // Saves generated images locally for Opensteer to deliver.
  "image_generation",
  // Current Run-local collaboration contract.
  "multi_agent_v2",
  "shell_tool",
  "view_image",
]);

/**
 * Features turned off on ambient installed Codex CLIs because they compete with
 * Opensteer's own surface, attach unmanaged MCP/plugin/hook channels outside
 * Opensteer approval routing, or trigger ambient side effects during a Run.
 */
export const codexBlockedFeatures: ReadonlySet<string> = new Set([
  "apps",
  "auth_elicitation",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "computer_use",
  "connectors",
  "daemon_auto_start",
  "enable_mcp_apps",
  "external_agent_memory_import",
  "goals",
  "hooks",
  "in_app_browser",
  "in_app_updates",
  "in_app_voice",
  "memories",
  "multi_agent",
  "plugin_sharing",
  "plugins",
  "remote_plugin",
  "skill_mcp_dependency_install",
  "skill_search",
  "standalone_web_search",
  "tool_suggest",
  "workspace_dependencies",
]);

/** Features additionally turned off on ephemeral no-tool title threads. */
const codexTitleDisabledFeatures: readonly string[] = [
  "code_mode_host",
  "image_generation",
  "multi_agent_v2",
  "shell_tool",
  "view_image",
];

/**
 * How strictly a Codex binary's feature table is enforced:
 * - `exact`: Opensteer ships and qualifies the exact binary, so every
 *   non-removed feature is pinned against `codexApprovedFeatures`.
 * - `invariants`: the person's own CLI updates independently, so only named
 *   required and blocked invariants are pinned and verified; unknown flags
 *   follow the CLI's own defaults.
 */
export type CodexFeatureBoundaryMode = "exact" | "invariants";

/** Every pinned feature mapped to whether a Run has it on. */
export type CodexFeatureBoundary = Readonly<Record<string, boolean>>;

const ambientRunFeatureBoundary: CodexFeatureBoundary = Object.freeze(
  Object.fromEntries([
    ...[...codexRequiredFeatures].map((name) => [name, true] as const),
    ...[...codexBlockedFeatures].map((name) => [name, false] as const),
  ]),
);

const ambientTitleFeatureBoundary: CodexFeatureBoundary = Object.freeze(
  Object.fromEntries([
    ...[...codexBlockedFeatures].map((name) => [name, false] as const),
    ...codexTitleDisabledFeatures.map((name) => [name, false] as const),
  ]),
);

export function codexFeatureBoundaryMode(
  providerState: Pick<HarnessProviderState, "kind">,
): CodexFeatureBoundaryMode {
  return providerState.kind === "ambient" ? "invariants" : "exact";
}

const featureNamePattern = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/u;
const featureListTimeoutMs = 30_000;
const featureListPageLimit = 16;
const configurableFeatures = new Map<string, Promise<readonly string[]>>();

/**
 * The feature boundary for one Codex executable.
 *
 * For shipped binaries (`exact`), reads the executable's feature list once in
 * an empty home so neither local configuration nor a profile can add or hide a
 * feature. For ambient user CLIs (`invariants`), returns the static required
 * and blocked sets directly without spawning or parsing `codex features list`.
 */
export async function codexFeatureBoundary(
  launch: CodexLaunch,
  mode: CodexFeatureBoundaryMode = "exact",
): Promise<CodexFeatureBoundary> {
  if (mode === "invariants") return ambientRunFeatureBoundary;
  const key = [executableIdentity(launch.executable), ...launch.arguments].join("\0");
  let names = configurableFeatures.get(key);
  if (!names) {
    names = readConfigurableFeatures(launch);
    configurableFeatures.set(key, names);
    names.catch(() => configurableFeatures.delete(key));
  }
  return Object.fromEntries((await names).map((name) => [name, codexApprovedFeatures.has(name)]));
}

/**
 * Approved features the shipped Codex keeps on whatever a client asks, so no
 * boundary that turns them off could hold. Codex normalizes `unified_exec` back
 * on unless managed policy pins it off, and since 0.178.0 only managed
 * requirements may turn off `daemon_updates`.
 */
const codexClientLockedFeatures: ReadonlySet<string> = new Set(["daemon_updates", "unified_exec"]);

/**
 * The no-tool feature boundary for an ephemeral Thread title turn.
 *
 * Every approved feature is off but those Codex keeps on: turning `shell_tool`
 * off removes the shell tools while `unified_exec` stays on, without tripping
 * the exact-match assertion.
 */
export async function codexTitleFeatureBoundary(
  launch: CodexLaunch,
  mode: CodexFeatureBoundaryMode = "exact",
): Promise<CodexFeatureBoundary> {
  if (mode === "invariants") return ambientTitleFeatureBoundary;
  return Object.fromEntries(
    Object.entries(await codexFeatureBoundary(launch, "exact")).map(([name, approved]) => [
      name,
      approved && codexClientLockedFeatures.has(name),
    ]),
  );
}

/**
 * The arguments that put a boundary in force on one Codex process.
 *
 * An `exact` boundary names every feature the shipped executable itself
 * listed, so each becomes a dedicated `--enable` or `--disable` flag. Since
 * Codex 0.177 `-c` accepts only keys of its legacy configuration schema and
 * refuses a listed feature outside it (0.178.0 refuses
 * `features.chatgpt_account_switching`), while the flags take every name the
 * executable lists, a dotted one included, on every release since 0.162.0.
 *
 * An `invariants` boundary names static features the person's own CLI may not
 * know, and both forms refuse an unknown name on a release that validates it.
 * It stays one `-c` table, which older releases read without validating.
 */
export function codexFeatureBoundaryArgs(
  boundary: CodexFeatureBoundary,
  mode: CodexFeatureBoundaryMode,
): string[] {
  if (mode === "invariants") return ["-c", codexFeatureBoundaryArgument(boundary)];
  return Object.entries(boundary).flatMap(([name, enabled]) => [
    enabled ? "--enable" : "--disable",
    name,
  ]);
}

/**
 * One inline table rather than a `-c` per feature: a feature name may hold a
 * dot, which a dotted override path would read as a nested table.
 */
export function codexFeatureBoundaryArgument(boundary: CodexFeatureBoundary): string {
  const entries = Object.entries(boundary).map(
    ([name, enabled]) => `${JSON.stringify(name)}=${String(enabled)}`,
  );
  return `features={${entries.join(",")}}`;
}

/**
 * Codex's own account of what is on in this process. A managed policy, or a
 * feature that keeps another on, can override what Opensteer asked for, and
 * only the effective state shows it.
 */
export async function assertCodexFeatureBoundary(
  client: CodexStdioClient,
  boundary: CodexFeatureBoundary,
  timeoutMs: number,
  mode: CodexFeatureBoundaryMode = "exact",
): Promise<void> {
  const conflicting: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === featureListPageLimit) {
      throw protocolError("Codex experimentalFeature/list kept paging without finishing");
    }
    const result = requireObject(
      await client.request(
        "experimentalFeature/list",
        cursor === undefined ? {} : { cursor },
        timeoutMs,
      ),
      "experimentalFeature/list result",
    );
    if (!Array.isArray(result.data)) {
      throw protocolError("Codex experimentalFeature/list result.data must be an array");
    }
    for (const value of result.data) {
      const feature = requireObject(value, "experimentalFeature/list feature");
      const name = requireString(feature.name, "experimentalFeature/list feature.name");
      if (feature.stage === "removed") continue;
      if (typeof feature.enabled !== "boolean") {
        throw protocolError(`Codex did not report whether ${name} is enabled`);
      }
      if (mode === "invariants") {
        if (Object.hasOwn(boundary, name) && feature.enabled !== boundary[name]) {
          conflicting.push(name);
        }
      } else if (feature.enabled !== (boundary[name] ?? false)) {
        conflicting.push(name);
      }
    }
    if (result.nextCursor === null || result.nextCursor === undefined) break;
    cursor = requireString(result.nextCursor, "experimentalFeature/list nextCursor");
  }
  if (conflicting.length > 0) {
    throw new OpensteerError({
      code: "forbidden",
      message: `Local Codex policy conflicts with the Opensteer feature boundary: ${conflicting.join(", ")}`,
    });
  }
}

/**
 * A person's CLI is updated in place, so the list is keyed by the file that
 * runs and its modification, not by the path that names it.
 */
function executableIdentity(executable: string): string {
  try {
    const file = realpathSync(executable);
    const { mtimeMs, size } = statSync(file);
    return `${file}\0${mtimeMs}\0${size}`;
  } catch {
    return executable;
  }
}

async function readConfigurableFeatures(launch: CodexLaunch): Promise<readonly string[]> {
  const home = await mkdtemp(join(tmpdir(), "opensteer-codex-features-"));
  try {
    const { code, signal, stderr, stdout } = await runSupervisedCommand({
      args: [...launch.arguments, "features", "list"],
      cwd: home,
      environment: {
        ...selectEnvironment(process.env, ["PATH"], process.platform),
        CODEX_HOME: home,
        HOME: home,
      },
      executable: launch.executable,
      timeoutMs: featureListTimeoutMs,
    });
    if (code !== 0)
      throw new Error(
        `features list exited with ${signal ?? `code ${code}`}: ${stderr.trim().slice(-1_024)}`,
      );
    return parseFeatureTable(stdout);
  } catch (error) {
    if (error instanceof OpensteerError) throw error;
    throw new OpensteerError({
      cause: error,
      // Inspection reports a missing executable as an engine that is not
      // installed, never as a fault.
      code: nodeErrorCode(error) === "ENOENT" ? "not_found" : "harness_error",
      message: `Codex could not list its features: ${error instanceof Error ? error.message : String(error)}`,
    });
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}

/**
 * `codex features list` prints one feature per line: its name, its stage (which
 * may be two words), and whether it is on. A removed feature no longer gates
 * anything, so it is left out of the boundary.
 */
function parseFeatureTable(output: string): readonly string[] {
  const names: string[] = [];
  for (const line of output.split("\n")) {
    const columns = line.trim().split(/\s+/u);
    const name = columns[0] ?? "";
    if (columns.length === 1 && name === "") continue;
    const enabled = columns.at(-1);
    if (
      columns.length < 3 ||
      !featureNamePattern.test(name) ||
      (enabled !== "true" && enabled !== "false")
    ) {
      throw protocolError(`Codex listed a feature Opensteer cannot read: ${line.slice(0, 200)}`);
    }
    if (columns.slice(1, -1).join(" ") !== "removed") names.push(name);
  }
  if (names.length === 0) throw protocolError("Codex listed no features");
  return names;
}
