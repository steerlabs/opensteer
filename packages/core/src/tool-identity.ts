import type { ToolIdentity } from "./events.js";

/** The namespace every tool the one Opensteer MCP server offers is reported under. */
export const opensteerToolNamespace = "opensteer";

/** The single Opensteer MCP tool that dispatches Home commands. */
export const opensteerCommandToolName = "opensteer_command";

const opensteerToolPrefixes = [
  "mcp__opensteer-direct__",
  "mcp_opensteer_direct_",
  "mcp__opensteer__",
  "mcp_opensteer_",
  "opensteer-direct__",
  "opensteer-direct:",
  "opensteer-direct/",
  "opensteer__",
  "opensteer:",
  "opensteer/",
] as const;

const genericMcpPrefix = /^mcp__([a-z0-9][a-z0-9._-]*)__(.+)$/iu;

/**
 * Strips any harness-specific Opensteer MCP prefix (Claude's `mcp__opensteer__`,
 * Antigravity's `mcp_opensteer_`, Muse's `opensteer:`/`opensteer/`, etc.) and
 * returns the bare Opensteer tool name, or null when the name carries none.
 */
export function stripOpensteerToolPrefix(name: string): string | null {
  for (const prefix of opensteerToolPrefixes) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Canonicalizes a tool identity across every harness and historical transcript
 * record so Opensteer MCP tools always resolve to `opensteer/<name>` regardless
 * of how an individual engine prefixed or wrapped them.
 */
export function normalizeToolIdentity(tool: ToolIdentity): ToolIdentity {
  const namespace = typeof tool.namespace === "string" ? tool.namespace : "";
  const trimmedName = (typeof tool.name === "string" ? tool.name : "").trim();
  const stripped = stripOpensteerToolPrefix(trimmedName);
  if (
    namespace === opensteerToolNamespace ||
    namespace === "mcp:opensteer" ||
    namespace === "mcp:opensteer-direct" ||
    namespace === "mcp:opensteer-local"
  ) {
    const name = stripped ?? trimmedName;
    return namespace === opensteerToolNamespace && name === tool.name
      ? tool
      : { namespace: opensteerToolNamespace, name };
  }
  if (stripped !== null) {
    return { namespace: opensteerToolNamespace, name: stripped };
  }
  if (!namespace.startsWith("mcp:")) {
    const match = genericMcpPrefix.exec(trimmedName);
    if (match?.[1] && match[2]) {
      const server = match[1].toLowerCase();
      if (server === "opensteer" || server === "opensteer-direct") {
        return { namespace: opensteerToolNamespace, name: match[2] };
      }
      return { namespace: `mcp:${server}`, name: match[2] };
    }
  }
  return trimmedName === tool.name && namespace === tool.namespace
    ? tool
    : { namespace, name: trimmedName };
}

export function isOpensteerCommandTool(tool: ToolIdentity | null | undefined): boolean {
  if (tool == null) return false;
  const normalized = normalizeToolIdentity(tool);
  return (
    normalized.namespace === opensteerToolNamespace && normalized.name === opensteerCommandToolName
  );
}

/** Host-authored Computer use steps are separate from the agent's outer MCP call. */
export const computerToolNamespace = "opensteer.integrations";

const gatewayToolNames = new Set([
  "computer_use",
  "computer_apps",
  "app_access_request",
  "plugin_search",
  "plugin_describe",
  "plugin_call",
]);

export function isIntegrationGatewayTool(tool: ToolIdentity): boolean {
  const normalized = normalizeToolIdentity(tool);
  return normalized.namespace === opensteerToolNamespace
    ? gatewayToolNames.has(normalized.name)
    : normalized.namespace === computerToolNamespace && normalized.name.startsWith("computer.");
}
