import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolAnnotations, AgentToolName } from "@opensteer/agent-tools";
import type { ToolExposureMode } from "../agents/run-tool-tokens.js";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so schemas never truncate.
export const MAX_PROXY_SCHEMA_BYTES = 8_000;
const MAX_SEARCH_RESULTS = 10;

/**
 * Core Opensteer tools declared directly on harnesses that freeze their toolbox per turn.
 * Everything else offered to the Run stays callable via `tool_search` + `tool_call` (and directly).
 */
export const PROXY_DIRECT_TOOLS: ReadonlySet<AgentToolName> = new Set([
  "opensteer_task_delegate",
  "opensteer_task_list",
  "opensteer_task_read",
  "opensteer_task_send",
  "opensteer_delegation_wait",
  "opensteer_ai_account_list",
  "ask_person",
  "send_to_person",
  "html_preview",
  "html_render",
  "tab_list",
  "tab_open",
  "tab_close",
  "opensteer_plugin_list",
  "plugin_search",
  "computer_use",
  "opensteer_state",
]);

export const DEFERRED_PROXY_GUIDE =
  "Only core Opensteer tools are declared directly. Call any other Opensteer tool named here with `tool_call({ name, arguments })`. `tool_search` finds tools and their schemas; a call that does not fit also returns its schema.";

export function toolExposureForDriver(driverKind: string): ToolExposureMode | undefined {
  return driverKind === "antigravity" ? "deferred-proxy" : undefined;
}

export function isProxyDirectTool(name: string): boolean {
  return PROXY_DIRECT_TOOLS.has(name as AgentToolName);
}

export interface SearchableMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Tool["inputSchema"];
}

export interface DeferredSearchResultTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Tool["inputSchema"];
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

function scoreTool(
  tool: Pick<SearchableMcpTool, "name" | "description">,
  terms: readonly string[],
) {
  const name = tool.name.toLowerCase();
  const parts = name.replace(/^opensteer_/u, "").split("_");
  const words = tool.description.toLowerCase().match(/[a-z0-9_]+/gu) ?? [];
  let total = 0;
  let matched = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (
      parts.some((part) => part.startsWith(term)) ||
      (term.includes("_") && name.includes(term))
    )
      total += 3;
    else if (words.some((word) => word.startsWith(term) && !word.startsWith("opensteer")))
      total += 1;
    else continue;
    matched++;
  }
  const specific = matched === terms.length && (terms.length > 1 || terms.includes(parts.at(-1)!));
  return { score: total, specific };
}

/**
 * Finds matching Opensteer tools for a deferred-proxy session within Antigravity's response budget.
 * Returns `null` when the query contains no searchable terms (e.g. punctuation only).
 */
export function searchDeferredTools(
  tools: readonly SearchableMcpTool[],
  query: string,
  commands: readonly { type: string; title: string }[] = [],
): DeferredSearchResultTool[] | null {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  if (terms.length === 0) return null;
  const found = tools
    .filter((tool) => tool.name !== TOOL_SEARCH && tool.name !== TOOL_CALL)
    .map((tool) => {
      if (tool.name !== "opensteer_commands" || !commands.length)
        return { tool, ...scoreTool(tool, terms) };
      // Keep matching commands together under their callable tool, inside the normal budget.
      const matches = commands
        .slice(0, 5)
        .map(({ type, title }) => `${type} (${title})`)
        .join(", ");
      return {
        tool: { ...tool, description: `Matching commands: ${matches}. ${tool.description}` },
        specific: false,
        score: 100,
      };
    })
    .filter((match) => match.score > 0)
    .sort(
      (a, b) =>
        Number(b.specific) - Number(a.specific) ||
        b.score - a.score ||
        a.tool.name.localeCompare(b.tool.name),
    )
    .slice(0, MAX_SEARCH_RESULTS);

  const results: DeferredSearchResultTool[] = [];
  for (const { tool, specific } of found) {
    // When a tool covers the query, keep weaker leads discoverable without paying for every schema.
    const showSchema = specific || !found[0]?.specific || tool.name === "opensteer_commands";
    const withSchema: DeferredSearchResultTool = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
    if (showSchema && utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
      results.push(withSchema);
      continue;
    }
    const compact: DeferredSearchResultTool = {
      name: tool.name,
      description: tool.description,
    };
    if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
      results.push(compact);
      continue;
    }
    if (results.length === 0) {
      results.push({
        name: tool.name,
        description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
      });
    }
    break;
  }
  return results;
}

/**
 * Antigravity adds `toolSummary` to its declared MCP schemas and can forward it
 * into call arguments (or nested proxy `arguments`); strip it before strict Zod parsing.
 */
export function stripAntigravityToolSummary(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (!("toolSummary" in value)) return value;
  const { toolSummary: _toolSummary, ...rest } = value as Record<string, unknown>;
  return rest;
}

export const toolSearchAnnotations: AgentToolAnnotations = {
  title: "Search Opensteer tools",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const toolCallAnnotations: AgentToolAnnotations = {
  title: "Invoke an Opensteer tool",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const toolSearchDefinition: Tool = {
  name: TOOL_SEARCH,
  description:
    "Find Opensteer tools you do not have yet. Pass the returned tool's name and your arguments to `tool_call`. Search by tool name or keywords.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", maxLength: 500 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: toolSearchAnnotations,
  execution: { taskSupport: "forbidden" },
};

export const toolCallDefinition: Tool = {
  name: TOOL_CALL,
  description:
    "Invoke any Opensteer MCP tool by exact name. A call that does not fit returns its schema.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact Opensteer MCP tool name." },
      arguments: { type: "object", description: "Arguments object for that tool." },
    },
    required: ["name"],
    additionalProperties: false,
  },
  annotations: toolCallAnnotations,
  execution: { taskSupport: "forbidden" },
};
