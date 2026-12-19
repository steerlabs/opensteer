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
      "assistant.turn_start",
      "assistant.idle",
    ],
  },
};

const copilotLostSessionSnippets = [
  "session event delivery failed: session not found",
  "session lock unavailable during is_session_generation_current",
] as const;

/**
 * Detects Copilot lost-session / stale-lock errors in either `error.message`
 * or `error.data.details` (matching T3 Code's `isCopilotLostSessionError`).
 */
export function isCopilotLostSessionError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const data = isRecord(error.data) ? error.data : undefined;
  const candidates: unknown[] = [error.message, data?.details, data?.message];
  return candidates.some(
    (value) =>
      typeof value === "string" &&
      copilotLostSessionSnippets.some((snippet) => value.toLowerCase().includes(snippet)),
  );
}

interface CopilotSessionRoutingState {
  readonly children: Map<string, string>;
  next:
    | { readonly kind: "assistant" | "thought"; readonly task: string; readonly text: string }
    | undefined;
  readonly tools: Map<string, Pick<AcpToolCall, "kind" | "meta">>;
}

/**
 * Per-session Copilot extension router (keyed by `sessionId`, never flat global
 * state). The raw event precedes its corresponding ACP chunk; do not emit raw
 * text directly as it would duplicate the reply.
 */
export function copilotUpdates() {
  const sessions = new Map<string, CopilotSessionRoutingState>();

  const sessionFor = (sessionId: string): CopilotSessionRoutingState => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { children: new Map(), next: undefined, tools: new Map() };
      sessions.set(sessionId, state);
    }
    return state;
  };

  const releaseIfEmpty = (sessionId: string, state: CopilotSessionRoutingState): void => {
    if (state.next === undefined && state.children.size === 0 && state.tools.size === 0) {
      sessions.delete(sessionId);
    }
  };

  return (update: unknown, sessionId?: string): readonly AcpNormalizedUpdate[] => {
    if (!isRecord(update)) return [];
    if (update.sessionUpdate === `${namespace}/sessionEvent` && isRecord(update.event)) {
      const event = update.event;
      const keyId =
        typeof event.sessionId === "string" && event.sessionId.length > 0
          ? event.sessionId
          : (sessionId ?? "default");
      const data = isRecord(event.data) ? event.data : {};
      const agent = typeof event.agentId === "string" ? event.agentId : undefined;
      const call = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      switch (event.type) {
        case "subagent.started":
          if (agent && call) sessionFor(keyId).children.set(agent, call);
          break;
        case "subagent.completed":
        case "subagent.failed": {
          const state = sessions.get(keyId);
          const key = call ?? (agent && state?.children.get(agent));
          if (state && agent) state.children.delete(agent);
          if (state && key && state.next?.task === key) state.next = undefined;
          if (state) releaseIfEmpty(keyId, state);
          if (key) {
            return [
              {
                key,
                kind: "subagent",
                state: event.type === "subagent.failed" ? "failed" : "completed",
                ...(typeof data.error === "string" ? { result: data.error } : {}),
              },
            ];
          }
          break;
        }
        case "assistant.message_delta":
        case "assistant.reasoning_delta": {
          const state = sessionFor(keyId);
          const task =
            typeof data.parentToolCallId === "string"
              ? data.parentToolCallId
              : agent !== undefined
                ? state.children.get(agent)
                : undefined;
          state.next =
            task && typeof data.deltaContent === "string"
              ? {
                  kind: event.type === "assistant.message_delta" ? "assistant" : "thought",
                  task,
                  text: data.deltaContent,
                }
              : undefined;
          releaseIfEmpty(keyId, state);
          break;
        }
        case "tool.execution_start": {
          if (
            call &&
            typeof data.mcpServerName === "string" &&
            typeof data.mcpToolName === "string"
          ) {
            sessionFor(keyId).tools.set(call, {
              meta: { mcp: { server: data.mcpServerName, tool: data.mcpToolName } },
            });
          } else if (call && ["grep", "rg", "glob"].includes(String(data.toolName))) {
            sessionFor(keyId).tools.set(call, { kind: "search" });
          }
          break;
        }
        case "session.compaction_complete":
          if (
            !agent &&
            data.success === true &&
            (data.outcome === undefined || data.outcome === "applied")
          ) {
            return [{ kind: "compaction" }];
          }
          break;
        case "assistant.idle": {
          const state = sessions.get(keyId);
          if (state) {
            state.next = undefined;
            releaseIfEmpty(keyId, state);
          }
          if (!agent && data.aborted !== true) return [{ kind: "reply-ended" }];
          break;
        }
      }
      return [];
    }

    const keyId = sessionId ?? "default";
    const state = sessions.get(keyId);
    if (!state) return normalizeAcpUpdate(update);

    return normalizeAcpUpdate(update).map((entry) => {
      if (entry.kind === "assistant" || entry.kind === "thought") {
        const delta = state.next;
        state.next = undefined;
        releaseIfEmpty(keyId, state);
        return delta?.kind === entry.kind && delta.text === entry.text
          ? { ...entry, nodeKey: delta.task }
          : entry;
      }
      if (entry.kind !== "tool") return entry;
      const call = entry.toolCall;
      const origin = call.meta?.[namespace];
      const task =
        isRecord(origin) && typeof origin.agentId === "string"
          ? state.children.get(origin.agentId)
          : undefined;
      const identity = state.tools.get(call.id);
      if (call.status === "failed" || call.status === "completed" || call.status === "cancelled") {
        state.tools.delete(call.id);
        releaseIfEmpty(keyId, state);
      }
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
