import { stripOpensteerToolPrefix, type ToolIdentity } from "@opensteer/core";
import { opensteerToolIdentity, type HarnessSessionContext } from "@opensteer/harness";
import {
  acpMcpTool,
  isOpensteerMcpServer,
  unwrapOpensteerToolCallProxy,
  validToolIdentity,
  type AcpPermissionRequest,
  type AcpToolCall,
} from "@opensteer/harness-acp";
import { isRecord } from "@opensteer/shared/isRecord";
import { identifyAntigravitySwarmToolCall } from "./protocol.js";

/** Where Antigravity's own tools are reported, as each engine reports its native tools. */
export const antigravityToolNamespace = "antigravity";

/**
 * Antigravity titles a running call "Running <tool>" and a permission prompt
 * "Run <tool>?". A command call is titled with the command itself, so only
 * its ACP kind says what it is.
 */
const antigravityToolTitle = /^Run(?:ning)? (?<name>[^\s?]+)\??$/u;

/** Antigravity permission prompt for an unwrapped Opensteer MCP tool. */
const opensteerMcpRunTitle =
  /^Run mcp(?:_(?:opensteer|opensteer-direct)_|__(?:opensteer|opensteer-direct)__)(?<tool>[A-Za-z0-9_-]+)\??$/u;

/** Antigravity permission prompt for a generic `MCP Tool <tool>?` dispatch envelope. */
const mcpToolPromptTitle = /^MCP Tool (?<tool>[A-Za-z0-9_-]+)\??$/u;

function hasShellCommandInput(rawInput: unknown): boolean {
  if (!isRecord(rawInput)) return false;
  return (
    typeof rawInput.CommandLine === "string" ||
    typeof rawInput.command_line === "string" ||
    typeof rawInput.command === "string"
  );
}

function isVerifiedOpensteerMcpTool(
  tool: string,
  rawInput: unknown,
  knownTools: readonly string[] | undefined,
): boolean {
  if (tool === "tool_search") return true;
  if (tool === "tool_call") {
    const unwrapped = unwrapOpensteerToolCallProxy(rawInput);
    if (!unwrapped) return false;
    return knownTools !== undefined && knownTools.includes(unwrapped.tool);
  }
  return knownTools !== undefined && knownTools.includes(tool);
}

/**
 * Verifies whether an Antigravity `session/request_permission` prompt targets
 * Opensteer's own MCP server (either via structured `MCP Tool <tool>?` with
 * `ServerName: "opensteer"` or Antigravity's `Run mcp_opensteer_<tool>?`
 * naming), rejecting shell commands and unlisted/spoofed tool names.
 */
export function isAntigravityOpensteerMcpRequest(
  request: Pick<AcpPermissionRequest, "toolCall">,
  context?: Partial<Pick<HarnessSessionContext, "agentTools">>,
): boolean {
  const title = request.toolCall.title?.trim() ?? "";
  if (!title) return false;
  const rawInput = request.toolCall.rawInput;
  const knownTools = context?.agentTools?.tools;

  const envelopeTool = mcpToolPromptTitle.exec(title)?.groups?.tool;
  if (envelopeTool !== undefined) {
    if (!isRecord(rawInput)) return false;
    const serverName = typeof rawInput.ServerName === "string" ? rawInput.ServerName : "";
    const toolName = typeof rawInput.ToolName === "string" ? rawInput.ToolName : "";
    if (!isOpensteerMcpServer(serverName) || toolName !== envelopeTool) return false;
    return isVerifiedOpensteerMcpTool(envelopeTool, rawInput.Arguments ?? rawInput, knownTools);
  }

  if (hasShellCommandInput(rawInput)) return false;
  const runTool = opensteerMcpRunTitle.exec(title)?.groups?.tool;
  if (runTool === undefined) return false;
  return isVerifiedOpensteerMcpTool(runTool, rawInput, knownTools);
}

/**
 * Names a call the way Antigravity does. agy 1.4+ reports an MCP call it
 * unwrapped before running either by the bare tool name or prefixed as
 * `mcp_opensteer_<tool>` / `mcp__opensteer__<tool>`, with no server metadata,
 * so any prefixed Opensteer name or listed Opensteer tool resolves to the
 * canonical `opensteer` namespace. Any other call it marks as MCP belongs to a
 * server it did not name, never to Antigravity itself.
 */
export function antigravityToolIdentity(
  call: AcpToolCall,
  context: Pick<HarnessSessionContext, "agentTools">,
): ToolIdentity | undefined {
  if (acpMcpTool(call)) return undefined;
  const swarm = identifyAntigravitySwarmToolCall(call);
  if (swarm && !swarm.mcp) {
    return { name: swarm.tool, namespace: antigravityToolNamespace };
  }
  const mcp = call.meta?.is_mcp_tool_call === true;
  if (call.kind === "execute" && !mcp)
    return { name: "run_command", namespace: antigravityToolNamespace };
  const name = call.title?.match(antigravityToolTitle)?.groups?.name;
  if (!name) return mcp ? opensteerToolIdentity(undefined, undefined) : undefined;
  const stripped = stripOpensteerToolPrefix(name);
  if (stripped !== null) {
    if (stripped === "tool_call") {
      const unwrapped = unwrapOpensteerToolCallProxy(call.rawInput);
      if (unwrapped) return validToolIdentity(opensteerToolIdentity("opensteer", unwrapped.tool));
    }
    return validToolIdentity(opensteerToolIdentity("opensteer", stripped));
  }
  if (name === "tool_call") {
    const unwrapped = unwrapOpensteerToolCallProxy(call.rawInput);
    if (unwrapped) return validToolIdentity(opensteerToolIdentity("opensteer", unwrapped.tool));
    return validToolIdentity(opensteerToolIdentity("opensteer", name));
  }
  if (name === "tool_search") {
    return validToolIdentity(opensteerToolIdentity("opensteer", name));
  }
  return validToolIdentity(
    context.agentTools.tools.includes(name)
      ? opensteerToolIdentity("opensteer", name)
      : mcp
        ? opensteerToolIdentity(undefined, name)
        : { name, namespace: antigravityToolNamespace },
  );
}

/**
 * Antigravity background commands and `schedule` timers hold the task's
 * completion until they wake the agent. Only an explicit daemon command
 * (`IsDaemon: true`) runs independently without holding completion.
 */
export function antigravityToolHoldsCompletion(call: AcpToolCall): boolean {
  if (call.kind !== "execute") return true;
  const input = call.rawInput;
  return !(
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    (input as { readonly IsDaemon?: unknown }).IsDaemon === true
  );
}
