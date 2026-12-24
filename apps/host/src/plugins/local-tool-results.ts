import { BlockedCallSchema } from "@opensteer/core";
import { agentToolFailureResult, agentToolRecordResult } from "@opensteer/agent-tools";
import {
  ContentBlockSchema,
  type CallToolResult,
  type ContentBlock,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { workspaceMcpStopReason, workspaceMcpStopResult } from "apps/mcp";
import { LocalMcpResultSchema } from "./engine-protocol.js";
import { execution, programRefusal, type Outcome } from "./engine-tool-results.js";
export { directOutcomeUnknown, projectDirectPluginTools } from "./engine-tool-results.js";

const presentation = z
  .object({ hostPresentation: z.enum(["blocked", "mcp"]), execution })
  .passthrough();

function isLocalPath(path: string) {
  return path.startsWith('tools["local-');
}

export function presentPluginToolResult(record: Record<string, unknown>): CallToolResult {
  // What the program did before it stays beside the refusal it ended on.
  const refusal = programRefusal(record.result);
  if (refusal)
    return { ...agentToolRecordResult({ ...record, error: refusal }), isError: true as const };
  const parsed = presentation.safeParse(record.result);
  if (!parsed.success) return agentToolRecordResult(record);
  const { value } = parsed.data.execution;
  const blocked = Array.isArray(value) ? null : BlockedCallSchema.safeParse(value.error);
  const direct = typeof record.operationId === "string";
  if (!direct && blocked?.success && !Array.isArray(value) && !value.ok)
    return agentToolFailureResult(blocked.data);

  const blocks = (call: Outcome) => {
    const result = LocalMcpResultSchema.safeParse(call.mcp);
    if (!result.success || !isLocalPath(call.path)) return null;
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
