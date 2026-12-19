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
 * Features off on a background-text thread on an ambient profile's Codex:
 * every one that gives the model a tool, opens a channel to the person, or
 * acts on its own. The person's CLI updates by itself, so only these are named
 * and its other features keep its own defaults.
 */
const codexTitleDisabledFeatures: readonly string[] = [
  "apps",
  "auth_elicitation",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "code_mode_host",
  "computer_use",
  "connectors",
  "daemon_auto_start",
  "enable_mcp_apps",
  "external_agent_memory_import",
  "goals",
  "hooks",
  "image_generation",
  "in_app_browser",
  "in_app_updates",
  "in_app_voice",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "plugin_sharing",
  "plugins",
  "remote_plugin",
  "shell_tool",
  "skill_mcp_dependency_install",
  "skill_search",
  "standalone_web_search",
  "tool_suggest",
  "view_image",
  "workspace_dependencies",
];

/**
 * Features Codex keeps on whatever a client asks, so no boundary that turns
 * them off could hold. Codex normalizes `unified_exec` back on unless managed
 * policy pins it off, and since 0.178.0 only managed requirements may turn off
 * `daemon_updates`. Turning `shell_tool` off removes the shell tools while
 * `unified_exec` stays on.
 */
const codexClientLockedFeatures: ReadonlySet<string> = new Set(["daemon_updates", "unified_exec"]);

/**
 * How a background-text thread's features are pinned:
 * - `exact`: an isolated profile's Codex is listed once, and every feature it
 *   lists is pinned off but those it keeps on.
 * - `invariants`: the person's own CLI updates independently, so only
 *   `codexTitleDisabledFeatures` is pinned and verified.
 */
export type CodexFeatureBoundaryMode = "exact" | "invariants";

/** Every pinned feature mapped to whether the thread has it on. */
export type CodexFeatureBoundary = Readonly<Record<string, boolean>>;

const ambientTitleFeatureBoundary: CodexFeatureBoundary = Object.freeze(
  Object.fromEntries(codexTitleDisabledFeatures.map((name) => [name, false] as const)),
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
 * The no-tool feature boundary for an ephemeral background-text thread. An
 * `exact` one reads the executable's feature list once, in an empty home so
 * neither local configuration nor a profile can add or hide a feature.
 */
export async function codexTitleFeatureBoundary(
  launch: CodexLaunch,
  mode: CodexFeatureBoundaryMode = "exact",
): Promise<CodexFeatureBoundary> {
  if (mode === "invariants") return ambientTitleFeatureBoundary;
  const key = [executableIdentity(launch.executable), ...launch.arguments].join("\0");
  let names = configurableFeatures.get(key);
  if (!names) {
    names = readConfigurableFeatures(launch);
    configurableFeatures.set(key, names);
    names.catch(() => configurableFeatures.delete(key));
  }
  return Object.fromEntries(
    (await names).map((name) => [name, codexClientLockedFeatures.has(name)]),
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
