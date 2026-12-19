/**
 * Features off on an ephemeral background-text thread (`generateText`):
 * every one that gives the model a tool, opens a channel to the person, or
 * acts on its own. We intentionally never enumerate `codex features list` or
 * assert `experimentalFeature/list` globally, because Codex routinely adds new
 * default-on or managed-locked flags (such as `daemon_updates`) that would
 * break background runs whenever a user upgrades their CLI.
 */
export const codexTitleDisabledFeatures: readonly string[] = [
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

/** Every targeted feature mapped to whether the thread has it on. */
export type CodexFeatureOverrides = Readonly<Record<string, boolean>>;

/** Targeted no-tool feature overrides applied to isolated/background-text threads. */
export const codexTitleFeatureOverrides: CodexFeatureOverrides = Object.freeze(
  Object.fromEntries(codexTitleDisabledFeatures.map((name) => [name, false] as const)),
);

/**
 * Targeted Codex thread config overrides matching T3 Code's `CodexAdapter`:
 * - `mcp_optional_startup_grace_ms`: lets slow optional user MCP servers start
 *   without blocking or recycling the shared app-server.
 * - `tools.update_plan.enabled`: keeps Codex's plan updates available.
 * - `features.concurrent_reasoning_summaries`: enables live reasoning summaries.
 * - `suppress_unstable_features_warning`: avoids spurious unstable-feature warnings.
 */
export const codexThreadRuntimeDefaults: Readonly<Record<string, unknown>> = Object.freeze({
  "features.concurrent_reasoning_summaries": true,
  mcp_optional_startup_grace_ms: 10_000,
  suppress_unstable_features_warning: true,
  "tools.update_plan.enabled": true,
});

/**
 * One inline table rather than a `-c` per feature: a feature name may hold a
 * dot, which a dotted override path would read as a nested table, and older
 * releases read inline tables without validating unknown feature keys.
 */
export function codexTitleFeatureArgument(
  overrides: CodexFeatureOverrides = codexTitleFeatureOverrides,
): string {
  const entries = Object.entries(overrides).map(
    ([name, enabled]) => `${JSON.stringify(name)}=${String(enabled)}`,
  );
  return `features={${entries.join(",")}}`;
}

/** CLI overrides that disable tool-exposing features on an ephemeral background-text process. */
export function codexTitleFeatureArgs(
  overrides: CodexFeatureOverrides = codexTitleFeatureOverrides,
): string[] {
  return [
    "-c",
    codexTitleFeatureArgument(overrides),
    "-c",
    "suppress_unstable_features_warning=true",
  ];
}
