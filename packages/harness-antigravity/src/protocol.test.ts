import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  listAntigravityDetachedChildren,
  plannerResponseHasToolCalls,
  readAntigravityExecutedModel,
  readAntigravitySwarmMembers,
  transcriptToSubagentEntries,
} from "./child-work.js";
import {
  antigravityChildToolSessionId,
  antigravityUpdateSteps,
  boundAntigravityCommandLine,
  boundAntigravityCommandText,
  classifyAntigravitySubagentToolCall,
  createAntigravityProtocolSession,
  createAntigravityReadRepair,
  isAntigravityCancelledToolCall,
  isAntigravityForwardedChildToolUpdate,
  normalizeAntigravityToolCallFrame,
  sanitizeAntigravityToolPayload,
} from "./protocol.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function encodeField(fieldNumber: number, payload: Buffer | string): Buffer {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(bytes.byteLength),
    bytes,
  ]);
}

describe("Antigravity protocol parity", () => {
  const parentSessionId = "11111111-1111-4111-8111-111111111111";
  const childSessionId = "22222222-2222-4222-8222-222222222222";

  it("filters forwarded child tool calls (<child-uuid>:<call-id>) out of root updates", () => {
    expect(antigravityChildToolSessionId(`${childSessionId}:call-1`, parentSessionId)).toBe(
      childSessionId,
    );
    expect(
      antigravityChildToolSessionId(`${parentSessionId}:call-1`, parentSessionId),
    ).toBeUndefined();
    expect(antigravityChildToolSessionId("call-1", parentSessionId)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${childSessionId}:`, parentSessionId)).toBeUndefined();

    const forwarded = {
      kind: "execute",
      sessionUpdate: "tool_call",
      status: "in_progress",
      title: "npm test",
      toolCallId: `${childSessionId}:tool-9`,
    };
    expect(isAntigravityForwardedChildToolUpdate(parentSessionId, forwarded)).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate(parentSessionId, {
        ...forwarded,
        sessionUpdate: "tool_call_content_chunk",
      }),
    ).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate(parentSessionId, {
        ...forwarded,
        toolCallId: `${parentSessionId}:tool-9`,
      }),
    ).toBe(false);

    const session = createAntigravityProtocolSession();
    expect(session.normalizeUpdate(forwarded, parentSessionId)).toEqual([{ kind: "ignore" }]);
    expect(
      session.normalizeUpdate(
        { ...forwarded, sessionUpdate: "tool_call_update", status: "completed" },
        parentSessionId,
      ),
    ).toEqual([{ kind: "ignore" }]);
  });

  it("translates update_steps tool calls into native plan updates and absorbs completion updates", () => {
    const steps = antigravityUpdateSteps({
      steps: [
        { status: "done", title: "Audit modules" },
        { status: "in_progress", title: "Write tests" },
        { title: "Verify lint" },
      ],
    });
    expect(steps).toEqual([
      { content: "Audit modules", priority: "medium", status: "completed" },
      { content: "Write tests", priority: "medium", status: "in_progress" },
      { content: "Verify lint", priority: "medium", status: "pending" },
    ]);

    const session = createAntigravityProtocolSession();
    expect(
      session.normalizeUpdate(
        {
          kind: "other",
          rawInput: { steps: [{ status: "done", title: "Step 1" }] },
          sessionUpdate: "tool_call",
          status: "in_progress",
          title: "Run update_steps",
          toolCallId: "plan-call-1",
        },
        parentSessionId,
      ),
    ).toEqual([{ kind: "plan", steps: [{ step: "Step 1", status: "completed" }] }]);

    // Terminal update without rawInput is ignored rather than leaking as a raw tool call.
    expect(
      session.normalizeUpdate(
        {
          sessionUpdate: "tool_call_update",
          status: "completed",
          toolCallId: "plan-call-1",
        },
        parentSessionId,
      ),
    ).toEqual([{ kind: "ignore" }]);
  });

  it("promotes non-zero command exitCode / exit_code to failed across tool_call -> tool_call_update", () => {
    const direct = normalizeAntigravityToolCallFrame({
      id: "cmd-1",
      kind: "execute",
      rawOutput: { combinedOutput: "boom", exitCode: 2 },
      status: "completed",
      title: "pytest",
    });
    expect(direct.status).toBe("failed");

    const zeroExit = normalizeAntigravityToolCallFrame({
      id: "cmd-0",
      kind: "execute",
      rawOutput: { combinedOutput: "ok", exit_code: 0 },
      status: "completed",
      title: "pytest",
    });
    expect(zeroExit.status).toBe("completed");

    // Tracks execute kind across frames when terminal update omits `kind`.
    const session = createAntigravityProtocolSession();
    const started = session.normalizeUpdate(
      {
        kind: "execute",
        rawInput: { CommandLine: "false" },
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "false",
        toolCallId: "cmd-2",
      },
      parentSessionId,
    );
    expect(started[0]).toMatchObject({
      kind: "tool",
      toolCall: { id: "cmd-2", status: "in_progress" },
    });

    const finished = session.normalizeUpdate(
      {
        rawOutput: { combined_output: "failed", exit_code: 1 },
        sessionUpdate: "tool_call_update",
        status: "completed",
        toolCallId: "cmd-2",
      },
      parentSessionId,
    );
    expect(finished[0]).toMatchObject({
      kind: "tool",
      toolCall: { id: "cmd-2", status: "failed" },
    });
  });

  it("repairs client_view_file failures and stuck calls when fs/read_text_file succeeded", () => {
    // Ordering 1: tool_call arrives before fs/read_text_file resolves.
    const repair = createAntigravityReadRepair("/ws");
    const initial = {
      locations: [{ path: "/ws/src/index.ts" }],
      sessionUpdate: "tool_call",
      status: "in_progress",
      title: "Running client_view_file",
      toolCallId: "read-1",
    };
    expect(repair.repair(parentSessionId, initial)).toEqual(initial);
    expect(repair.attempted("src/index.ts", true)).toEqual({
      sessionId: parentSessionId,
      toolCallId: "read-1",
    });
    expect(
      repair.repair(parentSessionId, {
        rawOutput: "client view error",
        sessionUpdate: "tool_call_update",
        status: "failed",
        toolCallId: "read-1",
      }),
    ).toEqual({
      sessionUpdate: "tool_call_update",
      status: "completed",
      toolCallId: "read-1",
    });

    // Ordering 2: fs/read_text_file resolves before tool_call arrives.
    repair.reset();
    expect(repair.attempted("/ws/README.md", true)).toBeUndefined();
    expect(
      repair.repair(parentSessionId, {
        rawInput: { absolute_path: "/ws/README.md" },
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "Running client_view_file",
        toolCallId: "read-2",
      }),
    ).toMatchObject({ status: "completed", toolCallId: "read-2" });

    // Refused read is NOT repaired to completed.
    repair.reset();
    expect(repair.attempted("/etc/passwd", false)).toBeUndefined();
    repair.repair(parentSessionId, {
      locations: [{ path: "/etc/passwd" }],
      sessionUpdate: "tool_call",
      status: "in_progress",
      title: "Running client_view_file",
      toolCallId: "read-3",
    });
    expect(
      repair.repair(parentSessionId, {
        rawOutput: "forbidden",
        sessionUpdate: "tool_call_update",
        status: "failed",
        toolCallId: "read-3",
      }),
    ).toMatchObject({ rawOutput: "forbidden", status: "failed" });
  });

  it("bridges native subagents and swarms into subagent lifecycle updates and settles kills", () => {
    const session = createAntigravityProtocolSession();

    // Native invoke_subagent launch
    const [subTool] = session.normalizeUpdate(
      {
        kind: "other",
        rawInput: { Prompt: "Inspect parser", Role: "Parser Reviewer" },
        rawOutput: JSON.stringify({ conversationId: childSessionId, model: "gemini-3.1-pro" }),
        sessionUpdate: "tool_call",
        status: "completed",
        title: "Running invoke_subagent",
        toolCallId: "sub-1",
      },
      parentSessionId,
    );
    expect(subTool?.kind).toBe("tool");
    if (subTool?.kind !== "tool") throw new Error("expected tool");
    expect(session.toolUpdates(subTool.toolCall)).toEqual([
      {
        key: "sub-1",
        kind: "subagent",
        awaited: false,
        model: "gemini-3.1-pro",
        originCallId: "sub-1",
        prompt: "Inspect parser",
        sessionReference: childSessionId,
        state: "started",
        title: "Parser Reviewer",
      },
    ]);

    // manage_subagents kill settles the tracked node
    expect(
      session.toolUpdates({
        id: "kill-1",
        kind: "other",
        rawInput: { Action: "kill", ConversationIds: [childSessionId] },
        status: "completed",
        title: "Running manage_subagents",
      }),
    ).toEqual([{ key: "sub-1", kind: "subagent", state: "interrupted" }]);

    // Swarm add formats title & bridges worker node
    const [swarmAdd] = session.normalizeUpdate(
      {
        kind: "other",
        rawInput: { action: "add", brief: "Audit tests", name: "auditor" },
        rawOutput: {
          conversation_id: "33333333-3333-4333-8333-333333333333",
          model: "claude-sonnet",
        },
        sessionUpdate: "tool_call",
        status: "completed",
        title: "Running swarm",
        toolCallId: "swarm-1",
      },
      parentSessionId,
    );
    expect(swarmAdd?.kind).toBe("tool");
    if (swarmAdd?.kind !== "tool") throw new Error("expected tool");
    expect(swarmAdd.toolCall.title).toBe("Add swarm worker @auditor");
    expect(session.toolUpdates(swarmAdd.toolCall)).toEqual([
      {
        key: "swarm-1",
        kind: "subagent",
        awaited: false,
        model: "claude-sonnet",
        originCallId: "swarm-1",
        prompt: "Audit tests",
        sessionReference: "33333333-3333-4333-8333-333333333333",
        state: "started",
        title: "@auditor",
      },
    ]);

    // Swarm kill settles the worker node
    const [swarmKill] = session.normalizeUpdate(
      {
        kind: "other",
        rawInput: { action: "kill", name: "@auditor" },
        sessionUpdate: "tool_call",
        status: "completed",
        title: "Running swarm",
        toolCallId: "swarm-kill-1",
      },
      parentSessionId,
    );
    expect(swarmKill?.kind).toBe("tool");
    if (swarmKill?.kind !== "tool") throw new Error("expected tool");
    expect(swarmKill.toolCall.title).toBe("Stop swarm worker @auditor");
    expect(session.toolUpdates(swarmKill.toolCall)).toEqual([
      { key: "swarm-1", kind: "subagent", state: "interrupted" },
    ]);

    // MCP tool with is_mcp_tool_call is NOT misclassified as a native subagent
    expect(
      classifyAntigravitySubagentToolCall({
        kind: "other",
        meta: { is_mcp_tool_call: true },
        rawInput: { action: "add", name: "x" },
        title: "Running swarm",
      }),
    ).toBe("mcp");
  });

  it("sanitizes and bounds oversized tool payloads, strips data URIs, duplicate formatted_output, and toolSummary", () => {
    const hugeCommand = `echo ${"a".repeat(20_000)}`;
    const hugeOutput = `${"x".repeat(10_000)}TAIL_MARKER`;
    const validBase64 = Buffer.from("png-bytes").toString("base64");

    const sanitized = sanitizeAntigravityToolPayload({
      CommandLine: hugeCommand,
      combinedOutput: hugeOutput,
      dataUri: "data:image/png;base64,AAAA",
      formatted_output: hugeOutput,
      imageBlock: { blob: "drop-me", data: validBase64, mimeType: "image/png", type: "image" },
      nested: Array.from({ length: 600 }, (_, i) => `item-${i}`),
    }) as Record<string, unknown>;

    expect(sanitized.CommandLine).toBe(boundAntigravityCommandLine(hugeCommand));
    expect((sanitized.CommandLine as string).endsWith("[Command truncated]")).toBe(true);
    expect(sanitized.combinedOutput).toBe(boundAntigravityCommandText(hugeOutput));
    expect((sanitized.combinedOutput as string).includes("TAIL_MARKER")).toBe(true);
    expect(sanitized).not.toHaveProperty("dataUri");
    expect(sanitized).not.toHaveProperty("formatted_output");
    expect(sanitized.imageBlock).toEqual({
      data: validBase64,
      mimeType: "image/png",
      type: "image",
    });
    expect((sanitized.nested as unknown[]).length).toBeLessThan(600);

    const frame = normalizeAntigravityToolCallFrame({
      id: "call-clean",
      rawInput: {
        Arguments: {
          arguments: { limit: 10, toolSummary: "List items" },
          name: "opensteer_task_read",
          toolSummary: "Outer summary",
        },
        toolSummary: "Top summary",
      },
      title: "x".repeat(12_000),
    });
    expect(frame.title!.length).toBeLessThanOrEqual(8_100);
    expect(frame.rawInput).toEqual({
      Arguments: {
        arguments: { limit: 10 },
        name: "opensteer_task_read",
      },
    });
  });

  it("detects cancelled Antigravity tool calls", () => {
    expect(isAntigravityCancelledToolCall({ id: "1", status: "cancelled" })).toBe(true);
    expect(
      isAntigravityCancelledToolCall({ id: "2", rawOutput: { canceled: true }, status: "failed" }),
    ).toBe(true);
    expect(
      isAntigravityCancelledToolCall({
        id: "3",
        rawOutput: { status: "CANCELLED" },
        status: "failed",
      }),
    ).toBe(true);
    expect(isAntigravityCancelledToolCall({ id: "4", status: "failed" })).toBe(false);
  });
});

describe("Antigravity child-work helpers", () => {
  it("parses batch subagent and sharded swarm launches", () => {
    const batch = antigravitySubagentLaunches({
      Subagents: [
        { Prompt: "Check A", Role: "Reviewer A" },
        { Prompt: "Check B", Role: "Reviewer B" },
      ],
    });
    expect(describeAntigravitySubagentLaunches(batch!)).toEqual({
      prompt: "Reviewer A\nCheck A\n\nReviewer B\nCheck B",
      title: "Reviewer A, Reviewer B",
    });

    const swarm = antigravitySubagentLaunches({
      action: "add",
      brief: "Fix tests",
      name: "worker",
      tasks: ["pkg-a", "pkg-b"],
    });
    expect(swarm).toEqual([
      { prompt: "Fix tests\n\npkg-a", role: "@worker-1" },
      { prompt: "Fix tests\n\npkg-b", role: "@worker-2" },
    ]);
  });

  it("decodes protobuf plannerResponseHasToolCalls accurately", () => {
    // Field 20 (planner response) with NO field 7 (tool calls) => false (final answer)
    const finalPayload = encodeField(20, encodeField(1, "Done!"));
    expect(plannerResponseHasToolCalls(finalPayload)).toBe(false);

    // Field 20 with field 7 (tool call) => true
    const withToolPayload = encodeField(
      20,
      Buffer.concat([encodeField(1, "Checking"), encodeField(7, encodeField(1, "call-1"))]),
    );
    expect(plannerResponseHasToolCalls(withToolPayload)).toBe(true);

    // Missing field 20 => undefined
    expect(plannerResponseHasToolCalls(encodeField(5, "other"))).toBeUndefined();
  });

  it("parses transcript.jsonl entries and reads executed model, swarm members, and detached children", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-child-work-"));
    temporaryDirectories.push(root);
    const rootSessionId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";
    const logsDir = join(root, "antigravity-acp", "brain", childId, ".system_generated", "logs");
    const swarmDir = join(
      root,
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "swarm",
    );
    const subagentsDir = join(
      root,
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "subagents",
    );
    await mkdir(logsDir, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    await mkdir(subagentsDir, { recursive: true });

    const lines = [
      JSON.stringify({ content: "Inspect module", step_index: 0, type: "SYSTEM_MESSAGE" }),
      JSON.stringify({
        content: "Checking files",
        model: "gemini-3.1-pro",
        status: "DONE",
        step_index: 1,
        thinking: "Let me inspect",
        tool_calls: [{ args: { Path: "/ws/a.ts" }, name: "read_file" }],
        type: "PLANNER_RESPONSE",
      }),
      JSON.stringify({
        content: "Created At: 2026-01-01\nexport const ok = true;",
        status: "DONE",
        step_index: 2,
        type: "TOOL_RESULT",
      }),
      JSON.stringify({
        content: "All good.",
        model: "gemini-3.1-pro",
        status: "DONE",
        step_index: 3,
        type: "PLANNER_RESPONSE",
      }),
    ].join("\n");
    await writeFile(join(logsDir, "transcript.jsonl"), `${lines}\n`);

    const entries = transcriptToSubagentEntries(lines, { prompt: "Inspect module" });
    expect(entries.map((entry) => entry.kind)).toEqual([
      "reasoning",
      "assistant_message",
      "tool",
      "assistant_message",
    ]);
    expect(entries[2]).toMatchObject({
      kind: "tool",
      name: "read_file",
      output: "export const ok = true;",
      status: "completed",
    });

    await expect(
      readAntigravityExecutedModel({ profileDirectory: root, sessionId: childId }),
    ).resolves.toBe("gemini-3.1-pro");

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          coordinator: { conversation_id: rootSessionId, role: "coordinator" },
          worker: {
            conversation_id: childId,
            desired_state: "RUNNING",
            phase: "RUNNING",
            role: "worker",
            wake_mode: "working",
          },
        },
      }),
    );
    const members = await readAntigravitySwarmMembers({ profileDirectory: root, rootSessionId });
    expect(members.get(childId)).toMatchObject({
      conversationId: childId,
      killed: false,
      name: "worker",
      working: true,
    });

    await writeFile(
      join(subagentsDir, `${childId}.json`),
      JSON.stringify({
        conversationId: childId,
        state: "SUBAGENT_STATE_RUNNING",
        subagentDescriptor: { role: "Reviewer" },
      }),
    );
    await expect(
      listAntigravityDetachedChildren({ profileDirectory: root, rootSessionId }),
    ).resolves.toEqual([
      { conversationId: childId, role: "Reviewer", state: "SUBAGENT_STATE_RUNNING" },
    ]);
  });
});
