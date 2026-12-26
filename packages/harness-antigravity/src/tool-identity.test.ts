import { describe, expect, it } from "vitest";
import { acpMcpTool, acpToolArguments } from "@opensteer/harness-acp";
import { antigravityToolHoldsCompletion, antigravityToolIdentity } from "./tool-identity.js";

const context = {
  agentTools: { tools: ["opensteer_task_read", "opensteer_automation_list"] },
} as Parameters<typeof antigravityToolIdentity>[1];

describe("Antigravity tool identity", () => {
  it("names calls by agy's title convention, never by free text", () => {
    const name = (call: Parameters<typeof antigravityToolIdentity>[0]) =>
      antigravityToolIdentity(call, context);
    expect(name({ id: "1", kind: "read", title: "Running view_file" })).toEqual({
      name: "view_file",
      namespace: "antigravity",
    });
    expect(name({ id: "2", kind: "search", title: "Run grep_search?" })).toEqual({
      name: "grep_search",
      namespace: "antigravity",
    });
    expect(name({ id: "3", kind: "execute", title: `ls ${"x".repeat(400)}` })).toEqual({
      name: "run_command",
      namespace: "antigravity",
    });
    expect(name({ id: "4", kind: "other", title: "Running opensteer_task_read" })).toEqual({
      name: "opensteer_task_read",
      namespace: "opensteer",
    });
    expect(name({ id: "4b", kind: "other", title: "Running mcp_opensteer_plugin_call" })).toEqual({
      name: "plugin_call",
      namespace: "opensteer",
    });
    expect(name({ id: "4c", kind: "other", title: "Run mcp__opensteer__browser_use?" })).toEqual({
      name: "browser_use",
      namespace: "opensteer",
    });
    // Structured MCP fields and unknown titles fall through to the ACP identity.
    expect(
      name({ id: "5", meta: { mcp: { server: "opensteer", tool: "x" } }, title: "opensteer_x" }),
    ).toBeUndefined();
    expect(name({ id: "6", kind: "other", title: "Thinking about it" })).toBeUndefined();
  });

  it("never takes another server's tool for one of Antigravity's own", () => {
    const name = (call: Omit<Parameters<typeof antigravityToolIdentity>[0], "id" | "meta">) =>
      antigravityToolIdentity({ id: "1", meta: { is_mcp_tool_call: true }, ...call }, context);
    expect(name({ kind: "other", title: "Running opensteer_task_read" })).toEqual({
      name: "opensteer_task_read",
      namespace: "opensteer",
    });
    expect(name({ kind: "other", title: "Running send_mail" })).toEqual({
      name: "send_mail",
      namespace: "mcp:unknown",
    });
    const unnamed = { name: "unknown", namespace: "mcp:unknown" };
    expect(name({ kind: "other", title: "Sending the mail" })).toEqual(unnamed);
    expect(name({ kind: "execute", title: "Sending the mail" })).toEqual(unnamed);
  });

  it("unwraps Opensteer tool_call proxy calls and strips Antigravity toolSummary", () => {
    const proxied = {
      id: "p1",
      kind: "other",
      title: "Running mcp_opensteer_tool_call",
      rawInput: {
        name: "opensteer_automation_list",
        arguments: { limit: 10, toolSummary: "List automations" },
      },
    };
    const identity = antigravityToolIdentity(proxied, context);
    expect(identity).toEqual({ name: "opensteer_automation_list", namespace: "opensteer" });
    expect(acpToolArguments(proxied, identity!)).toEqual({ limit: 10 });

    const viaCallMcpTool = {
      id: "p2",
      kind: "execute",
      title: "MCP Tool tool_call",
      rawInput: {
        ServerName: "opensteer",
        ToolName: "tool_call",
        Arguments: {
          name: "opensteer_automation_list",
          arguments: { limit: 5, toolSummary: "List automations" },
        },
      },
    };
    expect(acpMcpTool(viaCallMcpTool)).toEqual({
      server: "opensteer",
      tool: "opensteer_automation_list",
      arguments: { limit: 5 },
    });
    expect(
      acpToolArguments(viaCallMcpTool, {
        name: "opensteer_automation_list",
        namespace: "opensteer",
      }),
    ).toEqual({ limit: 5 });

    const stringified = {
      id: "p2b",
      kind: "execute",
      title: "MCP Tool tool_call",
      rawInput: {
        ServerName: "opensteer",
        ToolName: "tool_call",
        Arguments: JSON.stringify({
          name: "opensteer_automation_list",
          arguments: { limit: 7, toolSummary: "List" },
        }),
      },
    };
    expect(acpMcpTool(stringified)).toEqual({
      server: "opensteer",
      tool: "opensteer_automation_list",
      arguments: { limit: 7 },
    });

    expect(
      antigravityToolIdentity({ id: "p3", kind: "other", title: "Running tool_search" }, context),
    ).toEqual({ name: "tool_search", namespace: "opensteer" });
  });

  it("treats only explicit IsDaemon execute calls as not holding completion", () => {
    expect(
      antigravityToolHoldsCompletion({
        id: "t1",
        kind: "other",
        title: "Running schedule",
        rawInput: { DurationSeconds: 900, Prompt: "Check wave 2" },
      }),
    ).toBe(true);
    expect(
      antigravityToolHoldsCompletion({
        id: "t2",
        kind: "execute",
        title: "python3 process_media.py",
        rawInput: { CommandLine: "python3 process_media.py", IsDaemon: false },
      }),
    ).toBe(true);
    expect(
      antigravityToolHoldsCompletion({
        id: "t3",
        kind: "execute",
        title: "python3 process_media.py",
      }),
    ).toBe(true);
    expect(
      antigravityToolHoldsCompletion({
        id: "t4",
        kind: "execute",
        title: "pnpm dev",
        rawInput: { CommandLine: "pnpm dev", IsDaemon: true },
      }),
    ).toBe(false);
    expect(
      antigravityToolHoldsCompletion({
        id: "t5",
        kind: "other",
        title: "Running schedule",
        rawInput: { CronExpression: "*/5 * * * *", IsDaemon: true },
      }),
    ).toBe(true);
  });
});
