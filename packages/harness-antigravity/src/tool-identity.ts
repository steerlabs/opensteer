import { stripOpensteerToolPrefix, type ToolIdentity } from "@opensteer/core";
import { opensteerToolIdentity, type HarnessSessionContext } from "@opensteer/harness";
import {
  acpMcpTool,
  unwrapOpensteerToolCallProxy,
  validToolIdentity,
  type AcpToolCall,
} from "@opensteer/harness-acp";

/** Where Antigravity's own tools are reported, as each engine reports its native tools. */
export const antigravityToolNamespace = "antigravity";

/**
 * Antigravity titles a running call "Running <tool>" and a permission prompt
 * "Run <tool>?". A command call is titled with the command itself, so only
 * its ACP kind says what it is.
 */
const antigravityToolTitle = /^Run(?:ning)? (?<name>[^\s?]+)\??$/u;

/**
 * Names a call the way Antigravity does. agy 1.4 reports an MCP call it
 * unwrapped before running either by the bare tool name or prefixed as
 * `mcp_opensteer_<tool>` / `mcp__opensteer__<tool>`, with no server metadata,
 * so any prefixed Opensteer name or listed Opensteer tool resolves to the
 * canonical `opensteer` namespace.
 */
export function antigravityToolIdentity(
  call: AcpToolCall,
  context: Pick<HarnessSessionContext, "agentTools">,
): ToolIdentity | undefined {
  if (acpMcpTool(call)) return undefined;
  if (call.kind === "execute") return { name: "run_command", namespace: antigravityToolNamespace };
  const name = call.title?.match(antigravityToolTitle)?.groups?.name;
  if (!name) return undefined;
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
