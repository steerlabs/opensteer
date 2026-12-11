import { describe, expect, it } from "vitest";
import { normalizeToolIdentity, stripOpensteerToolPrefix, TabIdSchema } from "@opensteer/core";
import {
  activityStepHead,
  hasVisibleReasoning,
  liveThoughtLine,
  toolPresentation,
  turnTrace,
  workRows,
} from "./agent-activity-model.js";
import type { MessageEntry, PlaceEntry, ReasoningEntry, ToolEntry } from "./client.js";
import { withToolStep } from "../mock/mock-tool-step.js";

function makeTool(overrides: Partial<Omit<ToolEntry, "step">> = {}): ToolEntry {
  return withToolStep({
    arguments: {},
    callId: "call-1",
    completedAt: "2026-12-01T18:00:02.000Z",
    createdAt: "2026-12-01T18:00:00.000Z",
    id: "tool-1",
    integration: null,
    isError: false,
    kind: "tool",
    output: undefined,
    runId: "run-1",
    state: "done",
    streamText: "",
    tool: { name: "bash", namespace: "claude" },
    ...overrides,
  });
}

function makeReasoning(overrides: Partial<ReasoningEntry> = {}): ReasoningEntry {
  return {
    completedAt: "2026-12-01T18:00:04.000Z",
    createdAt: "2026-12-01T18:00:00.000Z",
    id: "r-1",
    kind: "reasoning",
    runId: "run-1",
    state: "done",
    text: "Checking the calendar booking details.",
    ...overrides,
  };
}

function makePlace(overrides: Partial<PlaceEntry> = {}): PlaceEntry {
  return {
    createdAt: "2026-12-01T18:00:03.000Z",
    id: "p-1",
    kind: "place",
    runId: "run-1",
    site: "https://mail.google.com/mail/u/1",
    tabId: TabIdSchema.parse("tab-1"),
    title: "15 min meeting between Tim Jang and Chad Sideris",
    ...overrides,
  };
}

function makeNote(overrides: Partial<MessageEntry> = {}): MessageEntry {
  return {
    author: { kind: "platform", cause: "test" },
    body: "Found the confirmation in Work Gmail.",
    createdAt: "2026-12-01T18:00:05.000Z",
    id: "m-1",
    kind: "message",
    messageKind: "assistant",
    runId: "run-1",
    ...overrides,
  };
}

describe("cross-harness tool normalization (all 8 harnesses)", () => {
  it("strips every Opensteer MCP prefix variant cleanly", () => {
    expect(stripOpensteerToolPrefix("mcp_opensteer_plugin_call")).toBe("plugin_call");
    expect(stripOpensteerToolPrefix("mcp__opensteer__plugin_call")).toBe("plugin_call");
    expect(stripOpensteerToolPrefix("mcp_opensteer_direct_browser_use")).toBe("browser_use");
    expect(stripOpensteerToolPrefix("opensteer__tab_open")).toBe("tab_open");
    expect(stripOpensteerToolPrefix("opensteer:plugin_call")).toBe("plugin_call");
    expect(stripOpensteerToolPrefix("opensteer/browser_use")).toBe("browser_use");
    expect(stripOpensteerToolPrefix("read_file")).toBeNull();
  });

  it("normalizes Opensteer plugin & browser tools across Antigravity, Claude, Codex, Muse, Cursor, OpenCode, Grok, Pi", () => {
    const cases: readonly {
      readonly harness: string;
      readonly entry: ToolEntry;
      readonly expectedLabel: string;
      readonly expectedIcon: string;
    }[] = [
      {
        harness: "antigravity single-underscore plugin_call",
        entry: makeTool({
          tool: { name: "mcp_opensteer_plugin_call", namespace: "antigravity" },
          arguments: { calls: { path: "tools.cal.list_bookings" } },
        }),
        expectedLabel: "Called tools.cal.list_bookings",
        expectedIcon: "puzzle",
      },
      {
        harness: "antigravity read_file",
        entry: makeTool({
          tool: { name: "read_file", namespace: "antigravity" },
          arguments: { path: "notes.md" },
        }),
        expectedLabel: "Read notes.md",
        expectedIcon: "file",
      },
      {
        harness: "claude double-underscore plugin_call",
        entry: makeTool({
          tool: { name: "mcp__opensteer__plugin_call", namespace: "claude" },
          arguments: { calls: { path: "tools.gmail.list" } },
        }),
        expectedLabel: "Called tools.gmail.list",
        expectedIcon: "puzzle",
      },
      {
        harness: "claude Agent subagent",
        entry: makeTool({
          tool: { name: "Agent", namespace: "claude" },
          arguments: { description: "Audit mobile layout" },
        }),
        expectedLabel: "Ran a subagent",
        expectedIcon: "share",
      },
      {
        harness: "codex exec_command",
        entry: makeTool({
          tool: { name: "exec_command", namespace: "codex" },
          arguments: { cmd: "git status" },
        }),
        expectedLabel: "Ran a command",
        expectedIcon: "terminal",
      },
      {
        harness: "codex functions/exec_command",
        entry: makeTool({
          tool: { name: "exec_command", namespace: "functions" },
          arguments: { cmd: "pnpm test" },
        }),
        expectedLabel: "Ran a command",
        expectedIcon: "terminal",
      },
      {
        harness: "codex functions/apply_patch",
        entry: makeTool({
          tool: { name: "apply_patch", namespace: "functions" },
          arguments: { patch: "*** Begin Patch" },
        }),
        expectedLabel: "Edited files",
        expectedIcon: "pencil",
      },
      {
        harness: "cursor mcpToolCall wrapper for Opensteer",
        entry: makeTool({
          tool: { name: "mcpToolCall", namespace: "cursor" },
          arguments: { server: "opensteer", name: "tab_open" },
        }),
        expectedLabel: "Opened a tab",
        expectedIcon: "browser",
      },
      {
        harness: "cursor get_mcp_tools lookup (snake_case)",
        entry: makeTool({
          tool: { name: "get_mcp_tools", namespace: "cursor" },
          arguments: { server: "opensteer" },
        }),
        expectedLabel: "Loaded opensteer tools",
        expectedIcon: "puzzle",
      },
      {
        harness: "claude ToolSearch deferred tool lookup",
        entry: makeTool({
          tool: { name: "ToolSearch", namespace: "claude" },
          arguments: { query: "select:mcp__opensteer__tab_open" },
        }),
        expectedLabel: "Loaded tools",
        expectedIcon: "puzzle",
      },
      {
        harness: "codex collaboration spawn_agent",
        entry: makeTool({
          tool: { name: "spawn_agent", namespace: "codex.collaboration" },
          arguments: { description: "Verify desktop screenshots" },
        }),
        expectedLabel: "Ran a subagent",
        expectedIcon: "share",
      },
      {
        harness: "codex view_image",
        entry: makeTool({
          tool: { name: "view_image", namespace: "codex" },
          arguments: { path: "screenshot.png" },
        }),
        expectedLabel: "Read screenshot.png",
        expectedIcon: "file",
      },
      {
        harness: "grok acp spawn_subagent",
        entry: makeTool({
          tool: { name: "spawn_subagent", namespace: "acp" },
          arguments: { description: "Check calendar booking" },
        }),
        expectedLabel: "Ran a subagent",
        expectedIcon: "share",
      },
      {
        harness: "grok acp run_shell_command",
        entry: makeTool({
          tool: { name: "run_shell_command", namespace: "acp" },
          arguments: { command: "ls -la" },
        }),
        expectedLabel: "Ran a command",
        expectedIcon: "terminal",
      },
      {
        harness: "antigravity PascalCase run_command",
        entry: makeTool({
          tool: { name: "run_command", namespace: "antigravity" },
          arguments: { CommandLine: "pnpm test", toolSummary: "Run unit tests" },
        }),
        expectedLabel: "Run unit tests",
        expectedIcon: "terminal",
      },
      {
        harness: "antigravity PascalCase read_file",
        entry: makeTool({
          tool: { name: "read_file", namespace: "antigravity" },
          arguments: { Path: "/repo/src/app.tsx" },
        }),
        expectedLabel: "Read app.tsx",
        expectedIcon: "file",
      },
      {
        harness: "cursor getMcpTools lookup",
        entry: makeTool({
          tool: { name: "getMcpTools", namespace: "cursor" },
          arguments: { server: "opensteer" },
        }),
        expectedLabel: "Loaded opensteer tools",
        expectedIcon: "puzzle",
      },
      {
        harness: "muse opensteer: prefix & bash",
        entry: makeTool({
          tool: { name: "opensteer:browser_use", namespace: "muse" },
        }),
        expectedLabel: "Ran a browser script",
        expectedIcon: "browser",
      },
      {
        harness: "muse read_file",
        entry: makeTool({
          tool: { name: "read_file", namespace: "muse" },
          arguments: { path: "README.md" },
        }),
        expectedLabel: "Read README.md",
        expectedIcon: "file",
      },
      {
        harness: "grok / acp read_file",
        entry: makeTool({
          tool: { name: "read_file", namespace: "acp" },
          arguments: { path: "src/index.ts" },
        }),
        expectedLabel: "Read index.ts",
        expectedIcon: "file",
      },
      {
        harness: "opencode mcp:opensteer namespace",
        entry: makeTool({
          tool: { name: "tab_list", namespace: "mcp:opensteer" },
        }),
        expectedLabel: "Looked at tabs",
        expectedIcon: "browser",
      },
      {
        harness: "pi read",
        entry: makeTool({
          tool: { name: "read", namespace: "pi" },
          arguments: { path: "package.json" },
        }),
        expectedLabel: "Read package.json",
        expectedIcon: "file",
      },
    ];

    for (const testCase of cases) {
      const presentation = toolPresentation(testCase.entry);
      expect(presentation.label, testCase.harness).toBe(testCase.expectedLabel);
      expect(presentation.icon, testCase.harness).toBe(testCase.expectedIcon);
    }
  });

  it("canonicalizes third-party mcp__server__tool identities", () => {
    expect(normalizeToolIdentity({ namespace: "claude", name: "mcp__github__list_prs" })).toEqual({
      namespace: "mcp:github",
      name: "list_prs",
    });
  });
});

describe("universal reasoning presentation across models", () => {
  it("extracts leading bold headings, strips markdown, and respects CJK punctuation", () => {
    expect(
      liveThoughtLine("**Tracing Gmail invite headers**\n\nChecking the open Cal.com session."),
    ).toBe("Tracing Gmail invite headers");
    expect(
      liveThoughtLine("Inspecting [Work Gmail](https://mail.google.com) `inbox`. Second sentence."),
    ).toBe("Inspecting Work Gmail inbox.");
    expect(liveThoughtLine("正在检查日历预约详情。接下来打开邮箱。")).toBe(
      "正在检查日历预约详情。",
    );
    expect(
      liveThoughtLine("<thought>**Tracing Gmail invite**\n\nChecking headers.</thought>"),
    ).toBe("Tracing Gmail invite");
    expect(liveThoughtLine("**Partial streaming heading")).toBe("Partial streaming heading");
    expect(liveThoughtLine("   \n\t  ")).toBe("");
  });

  it("reads only a thought's first block: a list or a new paragraph is not its line", () => {
    expect(liveThoughtLine("Check the reducer first\nthen the tests\n- also verify types")).toBe(
      "Check the reducer first then the tests",
    );
    expect(liveThoughtLine("- check foo\n- check bar")).toBe("check foo");
    expect(liveThoughtLine("I will:\n1. do a\n2. do b")).toBe("I will:");
    expect(liveThoughtLine("\n\nFirst part\n\nSecond part.")).toBe("First part");
    expect(liveThoughtLine("## Plan\nbody")).toBe("Plan");
  });

  it("filters empty / redacted reasoning rows, arriving or done, but keeps truncated ones", () => {
    const emptyDone = makeReasoning({ id: "r-empty", text: "   ", state: "done" });
    const truncated = makeReasoning({
      id: "r-trunc",
      text: "",
      previewTruncated: true,
      state: "done",
    });
    const streamingEmpty = makeReasoning({ id: "r-stream", text: "", state: "streaming" });
    expect(hasVisibleReasoning(emptyDone)).toBe(false);
    expect(hasVisibleReasoning(truncated)).toBe(true);
    const rows = workRows([emptyDone, truncated, streamingEmpty]);
    expect(rows.map((row) => row.key)).toEqual(["reasoning:r-trunc"]);
  });

  it("gates streaming state on active turn so interrupted turns never keep shimmering", () => {
    const streamingThought = makeReasoning({ state: "streaming", completedAt: null });
    expect(activityStepHead(streamingThought, { active: true })).toMatchObject({
      label: "Checking the calendar booking details.",
      tone: "running",
    });
    expect(activityStepHead(streamingThought, { active: false })).toMatchObject({
      label: "Checking the calendar booking details.",
      tone: "done",
    });
    const empty = makeReasoning({ state: "streaming", completedAt: null, text: "" });
    expect(activityStepHead(empty, { active: true }).label).toBe("Thinking");
    expect(activityStepHead(empty, { active: false }).label).toBe("Thought");
  });
});

describe("turnTrace across harnesses", () => {
  it("folds a mixed stretch of tools, a thought and a tab into one group and splits at notes", () => {
    const rows = workRows([
      makeTool({ id: "t1", callId: "c1", tool: { name: "run_command", namespace: "antigravity" } }),
      makeTool({ id: "t2", callId: "c2", tool: { name: "read_file", namespace: "antigravity" } }),
      makeTool({
        id: "t3",
        callId: "c3",
        tool: { name: "mcp_opensteer_plugin_call", namespace: "antigravity" },
        arguments: { calls: { path: "tools.cal.list_bookings" } },
      }),
      makeReasoning({
        id: "r1",
        text: "**Tracing Cal.com origin**\n\nNeed to inspect Work Gmail.",
      }),
      makeTool({ id: "t4", callId: "c4", tool: { name: "tab_open", namespace: "opensteer" } }),
      makePlace({ id: "p1" }),
      makeNote({ id: "m1" }),
      makeReasoning({ id: "r2", text: "Double-checking the timestamp." }),
    ]);
    expect(rows.map((row) => row.kind)).toEqual([
      "step",
      "step",
      "step",
      "reasoning",
      "step",
      "place",
      "note",
      "reasoning",
    ]);

    const items = turnTrace(rows, null);
    expect(items.map((item) => item.kind)).toEqual(["group", "row", "row"]);

    const groupItem = items[0]!;
    if (groupItem.kind !== "group") throw new Error("expected a group");
    expect(groupItem.group.live).toBeNull();
    expect(groupItem.group.rows).toHaveLength(6);
    expect(groupItem.group.places).toHaveLength(1);
    expect(groupItem.group.summary).toBe(
      "Ran 1 command, used mail.google.com and took 3 other actions",
    );

    // A lone thought after the note is that thought, read as its own line.
    expect(items[2]).toMatchObject({
      kind: "row",
      row: { kind: "reasoning", head: { label: "Double-checking the timestamp." } },
    });
  });

  it("marks the trailing stretch live with what it is doing and its latest thought", () => {
    const rows = workRows([
      makeReasoning({ id: "r1", text: "**Inspecting Work Gmail**\n\nChecking headers." }),
      makeTool({
        id: "t1",
        callId: "c1",
        state: "running",
        completedAt: null,
        tool: { name: "run_command", namespace: "antigravity" },
        arguments: { description: "Trace invite headers" },
      }),
    ]);

    const items = turnTrace(rows, null, { active: true });
    expect(items).toHaveLength(1);
    const first = items[0]!;
    if (first.kind !== "group") throw new Error("expected a group");
    expect(first.group.live).toEqual({
      head: expect.objectContaining({ label: "Trace invite headers", tone: "running" }),
      thought: "Inspecting Work Gmail",
    });
  });
});
