import { BlockedSchema, type Blocked } from "@opensteer/core";
import { agentToolFailureResult, agentToolRecordResult } from "@opensteer/agent-tools";
import {
  ContentBlockSchema,
  type CallToolResult,
  type ContentBlock,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { workspaceMcpStopReason, workspaceMcpStopResult } from "apps/mcp";
import { HostToolResultSchema, LocalMcpResultSchema } from "./engine-protocol.js";

const outcome = z
  .object({ path: z.string(), ok: z.boolean(), value: z.unknown().optional() })
  .passthrough();
const execution = z
  .object({ ok: z.literal(true), value: z.union([outcome, z.array(outcome)]) })
  .passthrough();
const presentation = z
  .object({
    hostPresentation: z.enum(["blocked", "mcp"]),
    hostMcp: z.literal(true).optional(),
    execution,
  })
  .passthrough();
type Outcome = z.infer<typeof outcome>;

function isLocalPath(path: string) {
  return path.startsWith('tools["local-');
}

/**
 * Which calls of a direct call reached a server or device tool whose answer was lost, as one
 * sentence naming each; `undefined` when none did. Only the Host's own envelope says so: a sandbox
 * tool's value is wrapped again, so it cannot claim it.
 */
export function directOutcomeUnknown(result: unknown): string | undefined {
  const parsed = z.object({ execution }).passthrough().safeParse(result);
  if (!parsed.success) return undefined;
  const { value } = parsed.data.execution;
  const calls = Array.isArray(value) ? value : [value];
  const lost = calls.flatMap((call, index) => {
    const local = call.ok ? HostToolResultSchema.safeParse(call.value) : undefined;
    return local?.success === true &&
      local.data.kind === "blocked" &&
      local.data.blocked.code === "outcome_unknown"
      ? [Array.isArray(value) ? `call ${index + 1} of ${calls.length} (${call.path})` : call.path]
      : [];
  });
  return lost.length
    ? `No answer came back from ${lost.join(" and ")}, so it may have taken effect.`
    : undefined;
}

/** The direct backend envelopes its values before handing them to the engine. */
export function projectDirectPluginTools(
  result: unknown,
  blockedNamespace?: (path: string) => Blocked | undefined,
) {
  const parsed = z.object({ execution }).passthrough().safeParse(result);
  if (!parsed.success) return result;
  let kind: "blocked" | "mcp" | undefined;
  const project = (call: Outcome): Outcome => {
    const blocked = call.ok ? undefined : blockedNamespace?.(call.path);
    if (blocked) {
      kind ??= "blocked";
      return {
        path: call.path,
        ok: false,
        error: blocked,
        ...("callLog" in call ? { callLog: call.callLog } : {}),
      };
    }
    if (!call.ok) return call;
    const local = HostToolResultSchema.safeParse(call.value);
    if (!local.success) return call;
    const { value: _value, ...rest } = call;
    switch (local.data.kind) {
      case "value": {
        const reason = workspaceMcpStopReason(local.data.value);
        return reason
          ? { ...rest, ok: false, value: workspaceMcpStopResult(reason) }
          : { ...rest, value: local.data.value };
      }
      case "blocked":
        kind ??= "blocked";
        return { ...rest, ok: false, error: local.data.blocked };
      case "mcp": {
        kind = "mcp";
        const reason = workspaceMcpStopReason(local.data.result);
        const mcp = reason ? workspaceMcpStopResult(reason) : local.data.result;
        return { ...rest, ok: mcp.isError !== true, mcp };
      }
    }
  };
  const body = parsed.data.execution;
  const value = Array.isArray(body.value) ? body.value.map(project) : project(body.value);
  return {
    ...parsed.data,
    execution: { ...body, value },
    ...(kind ? { hostPresentation: kind } : {}),
  };
}

export function presentPluginToolResult(record: Record<string, unknown>): CallToolResult {
  const parsed = presentation.safeParse(record.result);
  if (!parsed.success) return agentToolRecordResult(record);
  const { value } = parsed.data.execution;
  const blocked = Array.isArray(value) ? null : BlockedSchema.safeParse(value.error);
  const direct = typeof record.operationId === "string";
  if (!direct && blocked?.success && !Array.isArray(value) && !value.ok)
    return agentToolFailureResult(blocked.data);

  const blocks = (call: Outcome) => {
    const result = LocalMcpResultSchema.safeParse(call.mcp);
    if (!result.success || (!parsed.data.hostMcp && !isLocalPath(call.path))) return null;
    const reason = workspaceMcpStopReason(result.data);
    if (reason) return workspaceMcpStopResult(reason);
    return { ...result.data, content: z.array(ContentBlockSchema).parse(result.data.content) };
  };
  if (!direct && !Array.isArray(value)) return blocks(value) ?? agentToolRecordResult(record);
  const calls = Array.isArray(value) ? value : [value];
  const attachments = calls.flatMap<ContentBlock>((call) => blocks(call)?.content ?? []);
  if (!attachments.length) return agentToolRecordResult(record);
  const summary = calls.map(({ mcp, ...call }) => {
    const output = LocalMcpResultSchema.safeParse(mcp);
    return output.success ? { ...call, value: output.data.structuredContent ?? null } : call;
  });
  const formatted = agentToolRecordResult({
    ...record,
    result: {
      ...parsed.data,
      execution: { ...parsed.data.execution, value: Array.isArray(value) ? summary : summary[0] },
    },
  });
  return { ...formatted, content: [...formatted.content, ...attachments] };
}
