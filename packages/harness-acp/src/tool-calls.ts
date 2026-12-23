import { ToolIdentitySchema, type ToolIdentity } from "@opensteer/core";
import { opensteerToolIdentity } from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { unifiedDiff } from "@opensteer/shared/lineDiff";
import type { AcpToolCall } from "./types.js";

/** The ACP tool statuses after which a call takes no further frames. */
const terminalStatuses = new Set(["completed", "failed", "cancelled"]);

export function isTerminalAcpToolCall(call: AcpToolCall): boolean {
  return terminalStatuses.has(call.status ?? "");
}

/**
 * Reads one ACP `tool_call`, `tool_call_update` or permission subject. A frame
 * without an id names no call, so it is no call at all: inventing one would
 * fold every such frame onto a single fabricated call.
 */
export function parseAcpToolCall(value: unknown): AcpToolCall | undefined {
  if (!isRecord(value) || typeof value.toolCallId !== "string" || !value.toolCallId.trim())
    return undefined;
  const rawMeta = isRecord(value._meta) ? value._meta : undefined;
  const meta =
    isRecord(value.command_result) && !(rawMeta && "command_result" in rawMeta)
      ? { ...rawMeta, command_result: value.command_result }
      : rawMeta;
  return {
    id: value.toolCallId,
    ...(Array.isArray(value.content) ? { content: value.content } : {}),
    ...(typeof value.kind === "string" ? { kind: value.kind } : {}),
    ...(Array.isArray(value.locations) ? { locations: value.locations } : {}),
    ...(meta ? { meta } : {}),
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(value.rawInput !== undefined ? { rawInput: value.rawInput } : {}),
    ...(value.rawOutput !== undefined ? { rawOutput: value.rawOutput } : {}),
    ...(typeof value.status === "string" ? { status: value.status } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
  };
}

const OPENSTEER_PROXY_TOOLS = new Set(["tool_search", "tool_call"]);

/** Whether an MCP server name addresses Opensteer's own MCP surface. */
export function isOpensteerMcpServer(server: string): boolean {
  const normalized = server.trim().toLowerCase();
  return normalized === "opensteer" || normalized === "opensteer-direct";
}

function omitToolSummary(value: Record<string, unknown>): Record<string, unknown> {
  if (!("toolSummary" in value)) return value;
  const { toolSummary: _toolSummary, ...rest } = value;
  return rest;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Unwraps Opensteer's `tool_call({ name, arguments })` proxy so transcripts,
 * activity views, and tool attribution record the real underlying tool.
 */
export function unwrapOpensteerToolCallProxy(
  rawInput: unknown,
): { readonly tool: string; readonly arguments: Record<string, unknown> } | undefined {
  const input = parseJsonObject(rawInput);
  if (!input) return undefined;
  const nestedArguments = parseJsonObject(input.Arguments) ?? parseJsonObject(input.arguments);
  const inner =
    typeof input.name === "string"
      ? input
      : nestedArguments && typeof nestedArguments.name === "string"
        ? nestedArguments
        : undefined;
  const delegated = typeof inner?.name === "string" ? inner.name.trim() : "";
  if (!delegated || OPENSTEER_PROXY_TOOLS.has(delegated)) return undefined;
  const delegatedArgs = parseJsonObject(inner?.arguments);
  return { tool: delegated, arguments: delegatedArgs ? omitToolSummary(delegatedArgs) : {} };
}

/**
 * The MCP tool a call addressed, when the engine says so in structured
 * fields: `_meta.mcp` ({ server, tool }), or an MCP dispatch envelope's
 * `ServerName`/`ToolName` arguments.
 */
export function acpMcpTool(
  call: AcpToolCall,
): { readonly server: string; readonly tool: string; readonly arguments?: unknown } | undefined {
  const mcp = isRecord(call.meta?.mcp) ? call.meta.mcp : undefined;
  const input = isRecord(call.rawInput) ? call.rawInput : undefined;
  const server = text(mcp?.server) ?? text(input?.ServerName);
  const tool = text(mcp?.tool) ?? text(input?.ToolName);
  if (!server || !tool) return undefined;
  if (isOpensteerMcpServer(server) && tool === "tool_call") {
    const unwrapped = unwrapOpensteerToolCallProxy(call.rawInput);
    if (unwrapped) {
      return { server: "opensteer", tool: unwrapped.tool, arguments: unwrapped.arguments };
    }
  }
  return { server, tool };
}

/** The arguments to record on `tool.started`, unwrapping Opensteer's `tool_call` proxy when used. */
export function acpToolArguments(call: AcpToolCall, tool: ToolIdentity): unknown {
  const mcp = acpMcpTool(call);
  if (mcp?.arguments !== undefined) return mcp.arguments;
  if (tool.namespace === "opensteer" && tool.name !== "tool_call") {
    const unwrapped = unwrapOpensteerToolCallProxy(call.rawInput);
    if (unwrapped?.tool === tool.name) return unwrapped.arguments;
  }
  return call.rawInput;
}

/**
 * Names a call from its structured fields. ACP has no tool name: `title` is
 * free text for people (Antigravity titles a command call with the whole
 * command), so it is never an identity. An engine hook that knows its own
 * title convention runs first; this is what remains.
 */
export function acpToolIdentity(call: AcpToolCall): ToolIdentity {
  const mcp = acpMcpTool(call);
  return (
    (mcp && validToolIdentity(opensteerToolIdentity(mcp.server, mcp.tool))) ||
    (call.name && validToolIdentity({ name: call.name, namespace: "acp" })) || {
      name: validToolIdentity({ name: call.kind ?? "", namespace: "acp" })?.name ?? "other",
      namespace: "acp",
    }
  );
}

/** The identity when the Host can record it, otherwise nothing. */
export function validToolIdentity(identity: ToolIdentity): ToolIdentity | undefined {
  const parsed = ToolIdentitySchema.safeParse({
    name: identity.name.trim(),
    namespace: identity.namespace.trim(),
  });
  return parsed.success ? parsed.data : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * What an edit changed, as unified diff text, from the file blocks ACP reports beside a call whose
 * input may name only the file. A failed call keeps its error.
 */
export function acpFileChanges(call: AcpToolCall): string | undefined {
  if (call.status !== "completed") return undefined;
  const changes = (call.content ?? []).flatMap((block) =>
    isRecord(block) &&
    block.type === "diff" &&
    typeof block.path === "string" &&
    typeof block.newText === "string"
      ? [
          unifiedDiff(
            block.path,
            typeof block.oldText === "string" ? block.oldText : null,
            block.newText,
          ),
        ]
      : [],
  );
  return changes.length > 0 ? changes.join("\n") : undefined;
}
