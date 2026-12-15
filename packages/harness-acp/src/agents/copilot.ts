// Copilot's extension feed and delta matching follow T3 Code's copilotAcp integration.
import { isRecord } from "@opensteer/shared/isRecord";
import { normalizeAcpUpdate } from "../adapter.js";
import type { AcpNormalizedUpdate, AcpToolCall } from "../types.js";

const namespace = "github.com/copilot";
export const copilotMetadata = {
  [namespace]: {
    events: [
      "subagent.started",
      "subagent.completed",
      "subagent.failed",
      "assistant.message_delta",
      "assistant.reasoning_delta",
      "tool.execution_start",
      "session.compaction_complete",
      "assistant.idle",
    ],
  },
};

/** One router per native process. The raw event precedes its corresponding
 * ACP chunk. Do not emit the raw text as it would duplicate the reply. */
export function copilotUpdates() {
  const children = new Map<string, string>();
  const tools = new Map<string, Pick<AcpToolCall, "kind" | "meta">>();
  let next: { kind: "assistant" | "thought"; text: string; task: string } | undefined;
  return (update: unknown): readonly AcpNormalizedUpdate[] => {
    if (!isRecord(update)) return [];
    if (update.sessionUpdate === namespace + "/sessionEvent" && isRecord(update.event)) {
      const event = update.event;
      const data = isRecord(event.data) ? event.data : {};
      const agent = typeof event.agentId === "string" ? event.agentId : undefined;
      const call = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      switch (event.type) {
        case "subagent.started":
          if (agent && call) children.set(agent, call);
          break;
        case "subagent.completed":
        case "subagent.failed": {
          const key = call ?? (agent && children.get(agent));
          if (agent) children.delete(agent);
          if (key && next?.task === key) next = undefined;
          if (key)
            return [
              {
                kind: "subagent",
                key,
                state: event.type === "subagent.failed" ? "failed" : "completed",
                ...(typeof data.error === "string" ? { result: data.error } : {}),
              },
            ];
          break;
        }
        case "assistant.message_delta":
        case "assistant.reasoning_delta": {
          const task =
            typeof data.parentToolCallId === "string"
              ? data.parentToolCallId
              : agent && children.get(agent);
          next =
            task && typeof data.deltaContent === "string"
              ? {
                  kind: event.type === "assistant.message_delta" ? "assistant" : "thought",
                  text: data.deltaContent,
                  task,
                }
              : undefined;
          break;
        }
        case "tool.execution_start":
          if (
            call &&
            typeof data.mcpServerName === "string" &&
            typeof data.mcpToolName === "string"
          )
            tools.set(call, {
              meta: { mcp: { server: data.mcpServerName, tool: data.mcpToolName } },
            });
          else if (call && ["grep", "rg", "glob"].includes(String(data.toolName)))
            tools.set(call, { kind: "search" });
          break;
        case "session.compaction_complete":
          if (
            !agent &&
            data.success === true &&
            (data.outcome === undefined || data.outcome === "applied")
          )
            return [{ kind: "compaction" }];
          break;
        case "assistant.idle":
          next = undefined;
          if (!agent && data.aborted !== true) return [{ kind: "reply-ended" }];
      }
      return [];
    }
    return normalizeAcpUpdate(update).map((entry) => {
      if (entry.kind === "assistant" || entry.kind === "thought") {
        const delta = next;
        next = undefined;
        return delta?.kind === entry.kind && delta.text === entry.text
          ? { ...entry, nodeKey: delta.task }
          : entry;
      }
      if (entry.kind !== "tool") return entry;
      const call = entry.toolCall;
      const origin = call.meta?.[namespace];
      const task =
        isRecord(origin) && typeof origin.agentId === "string"
          ? children.get(origin.agentId)
          : undefined;
      const identity = tools.get(call.id);
      if (call.status === "failed" || call.status === "completed" || call.status === "cancelled")
        tools.delete(call.id);
      return {
        ...entry,
        ...(task ? { nodeKey: task } : {}),
        toolCall: {
          ...call,
          ...identity,
          ...(identity?.meta ? { meta: { ...call.meta, ...identity.meta } } : {}),
        },
      };
    });
  };
}
