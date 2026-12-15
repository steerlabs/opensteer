import { expect, it } from "vitest";
import { agentHooks, agentPolicy } from "./compatibility.js";
import { copilotUpdates } from "./copilot.js";

const event = (type: string, data: Record<string, unknown>, agentId?: string) => ({
  sessionUpdate: "github.com/copilot/sessionEvent",
  event: { type, data, agentId },
});
const message = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } };
it("routes each matching Copilot chunk once without leaking child state across sessions", () => {
  const agent = "github-copilot-cli";
  const firstHooks = agentHooks(agent);
  const secondHooks = agentHooks(agent);
  const first = (frame: unknown) => firstHooks.normalizeUpdate!(frame);
  const second = (frame: unknown) => secondHooks.normalizeUpdate!(frame);
  expect(agentPolicy(agent).clientCapabilities.metadata).toMatchObject({
    "github.com/copilot": {
      events: expect.arrayContaining(["subagent.started", "subagent.completed"]),
    },
  });
  first(event("subagent.started", { toolCallId: "job" }, "child"));
  const delta = event("assistant.message_delta", { deltaContent: "answer" }, "child");
  expect(first(delta)).toEqual([]);
  second(delta);
  expect(second(message)).toEqual([{ kind: "assistant", text: "answer" }]);
  expect(first(message)).toEqual([{ kind: "assistant", text: "answer", nodeKey: "job" }]);
  expect(first(message)).toEqual([{ kind: "assistant", text: "answer" }]);
  first(event("assistant.message_delta", { deltaContent: "something else" }, "child"));
  expect(first(message)).toEqual([{ kind: "assistant", text: "answer" }]);
  expect(first(event("subagent.failed", { error: "timeout" }, "child"))).toEqual([
    { kind: "subagent", key: "job", state: "failed", result: "timeout" },
  ]);
  first(delta);
  expect(first(message)).toEqual([{ kind: "assistant", text: "answer" }]);
});
it("preserves MCP identity across tool frames and clears it on completion", () => {
  const route = copilotUpdates();
  const tool = { sessionUpdate: "tool_call", toolCallId: "t", kind: "read", title: "Tool" };
  route(
    event("tool.execution_start", {
      toolCallId: "t",
      mcpServerName: "opensteer",
      mcpToolName: "list_devices",
    }),
  );
  const named = {
    kind: "tool",
    toolCall: { meta: { mcp: { server: "opensteer", tool: "list_devices" } } },
  };
  expect(route(tool)).toMatchObject([named]);
  expect(route({ ...tool, sessionUpdate: "tool_call_update", status: "completed" })).toMatchObject([
    named,
  ]);
  expect(route(tool)).not.toMatchObject([named]);
  expect(route(event("session.compaction_complete", { success: true }, "child"))).toEqual([]);
  expect(route(event("session.compaction_complete", { success: true }))).toEqual([
    { kind: "compaction" },
  ]);
});
