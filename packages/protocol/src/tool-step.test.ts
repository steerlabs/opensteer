import {
  DeviceIdSchema,
  utf8ByteLength,
  type IntegrationCallSubject,
  type ToolIdentity,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { formatComputerUseResultHead } from "./computer-use-result-text.js";
import {
  classifyToolCall,
  displayCommand,
  settleToolStep,
  settlesFromOutput,
  toolCallStep,
  toolCardStatus,
  toolStepMaxBytes,
  ToolStepSchema,
  ToolStepViewSchema,
  type ToolStep,
} from "./tool-step.js";

const tool = (namespace: string, name: string): ToolIdentity => ({ namespace, name });
const classify = (identity: ToolIdentity | null, args: unknown, integration = null) =>
  classifyToolCall({ tool: identity, arguments: args, integration });

const mac = DeviceIdSchema.parse("rnr_35a353b8-9b64-4600-9eb1-e25db7c052a3");
const slack = {
  app: "Slack",
  bundleId: "com.tinyspeck.slackmacgap",
  computer: "Studio",
  runnerId: mac,
};
const onSlack = (operation: string, effect: "read" | "write"): IntegrationCallSubject => ({
  account: "This computer",
  computerApp: slack,
  effect,
  integration: "Computer use",
  operation: { name: operation, title: operation },
});

describe("classifyToolCall", () => {
  it.each<[string, ToolIdentity | null, unknown, ToolStep]>([
    [
      "a Codex command, out of its login shell and working directory",
      tool("codex", "shell"),
      { command: `/bin/zsh -lc "cd /repo && pnpm test"` },
      { kind: "command", effect: "write", target: "pnpm test" },
    ],
    [
      "a Claude command with its description",
      tool("claude", "Bash"),
      { command: "pnpm lint", description: "Lint the repo" },
      { kind: "command", effect: "write", target: "pnpm lint", description: "Lint the repo" },
    ],
    [
      "an argv command",
      tool("codex", "exec_command"),
      { command: ["bash", "-lc", "pnpm build"] },
      { kind: "command", effect: "write", target: "pnpm build" },
    ],
    [
      "a command Codex parsed as a read",
      tool("codex", "shell"),
      {
        command: "/bin/zsh -lc 'cat src/a.ts'",
        commandActions: [{ command: "cat src/a.ts", name: "a.ts", path: "src/a.ts", type: "read" }],
      },
      {
        kind: "read",
        effect: "read",
        action: "command",
        paths: ["src/a.ts"],
        target: "cat src/a.ts",
        subject: "a.ts",
      },
    ],
    [
      "a command Codex parsed as a search",
      tool("codex", "shell"),
      { command: "rg foo", commandActions: [{ command: "rg foo", query: "foo", type: "search" }] },
      { kind: "search", effect: "read", action: "command", target: "rg foo", subject: "foo" },
    ],
    [
      "a command whose parts differ, which stays a command",
      tool("codex", "shell"),
      {
        command: "cat a && pnpm test",
        commandActions: [
          { command: "cat a", path: "a", type: "read" },
          { command: "pnpm test", type: "unknown" },
        ],
      },
      { kind: "command", effect: "write", target: "cat a && pnpm test" },
    ],
    [
      "a browser harness command",
      tool("codex", "shell"),
      { command: `"$OPENSTEER_BROWSER_HARNESS" --tab tab-a evaluate` },
      {
        kind: "command",
        effect: "write",
        action: "browser",
        target: `"$OPENSTEER_BROWSER_HARNESS" --tab tab-a evaluate`,
      },
    ],
    [
      "a file read",
      tool("claude", "Read"),
      { file_path: "/repo/docs/architecture.md" },
      { kind: "read", effect: "read", paths: ["/repo/docs/architecture.md"] },
    ],
    [
      "a code search",
      tool("claude", "Grep"),
      { pattern: "admitCommand", path: "apps/host" },
      { kind: "search", effect: "read", target: "admitCommand", paths: ["apps/host"] },
    ],
    [
      "an edit",
      tool("claude", "Edit"),
      { file_path: "src/a.ts", old_string: "a", new_string: "b" },
      { kind: "edit", effect: "write", paths: ["src/a.ts"] },
    ],
    [
      "a web search",
      tool("claude", "WebSearch"),
      { query: "expo router" },
      { kind: "web-search", effect: "read", target: "expo router" },
    ],
    [
      "a page Codex opened while searching",
      tool("codex", "web_search"),
      { action: { type: "openPage", url: "https://expo.dev" } },
      { kind: "web-page", effect: "read", target: "https://expo.dev" },
    ],
    [
      "a plan, by the step in flight",
      tool("claude", "TodoWrite"),
      {
        todos: [
          { content: "Read", status: "completed" },
          { content: "Wire the reducer", status: "in_progress" },
        ],
      },
      { kind: "plan", effect: "read", target: "Wire the reducer" },
    ],
    [
      "a step Claude adds to its task list, by its subject",
      tool("claude", "TaskCreate"),
      { subject: "Wire the reducer", description: "…", activeForm: "Wiring the reducer" },
      { kind: "plan", effect: "read", target: "Wire the reducer" },
    ],
    [
      "a step of Claude's task list changing",
      tool("claude", "TaskUpdate"),
      { taskId: "2", status: "completed" },
      { kind: "plan", effect: "read" },
    ],
    [
      "Claude reading its task list",
      tool("claude", "TaskList"),
      {},
      { kind: "plan", effect: "read" },
    ],
    [
      "Claude reading one step of its task list",
      tool("claude", "TaskGet"),
      { taskId: "2" },
      { kind: "plan", effect: "read" },
    ],
    [
      "a command Claude watches",
      tool("claude", "Monitor"),
      { command: "tail -f build.log", description: "Build output", timeout_ms: 300_000 },
      {
        kind: "command",
        effect: "write",
        target: "tail -f build.log",
        description: "Build output",
      },
    ],
    [
      "a WebSocket Claude watches",
      tool("claude", "Monitor"),
      { ws: { url: "wss://example.test/events" }, description: "Deploy events", timeout_ms: 1 },
      {
        kind: "other",
        effect: "write",
        name: "Monitor",
        target: "wss://example.test/events",
        description: "Deploy events",
      },
    ],
    [
      "Claude marking background commands to wait for",
      tool("opensteer", "background_wait"),
      { ids: ["bash-1"], waiting: true },
      { kind: "home", effect: "read", name: "background_wait", action: "wait" },
    ],
    [
      "Claude clearing a background wait",
      tool("opensteer", "background_wait"),
      { ids: ["bash-1"], waiting: false },
      { kind: "home", effect: "read", name: "background_wait", action: "clear" },
    ],
    [
      "a subagent",
      tool("claude", "Task"),
      { description: "Review the diff", prompt: "…" },
      { kind: "delegate", effect: "write", action: "spawn", target: "Review the diff" },
    ],
    [
      "Codex waiting on its subagents",
      tool("codex.collaboration", "wait"),
      { ids: ["agent-1"] },
      { kind: "delegate", effect: "write", action: "wait" },
    ],
    [
      "Claude reading a background task's output",
      tool("claude", "TaskOutput"),
      { task_id: "bash-1" },
      { kind: "delegate", effect: "write", action: "output" },
    ],
    [
      "an image",
      tool("codex", "image_generation"),
      { prompt: "a fox" },
      { kind: "image", effect: "write", target: "a fox" },
    ],
    [
      "an MCP tool, out of the wrapper an engine records it in",
      tool("codex", "mcpToolCall"),
      { server: "Linear", tool: "create_issue", arguments: { title: "Fix login" } },
      {
        kind: "mcp",
        effect: "write",
        name: "create_issue",
        subject: "linear",
        target: "Fix login",
      },
    ],
    [
      "one of Opensteer's own tools, reached through the same wrapper, by its own arguments",
      tool("codex", "mcpToolCall"),
      { server: "opensteer", tool: "opensteer_task_update", args: { done: true, title: "Ship" } },
      {
        kind: "home",
        effect: "write",
        name: "opensteer_task_update",
        action: "done",
        subject: "Ship",
      },
    ],
    [
      "marking a task done",
      tool("opensteer", "opensteer_task_update"),
      { done: true, title: "Ship it" },
      {
        kind: "home",
        effect: "write",
        name: "opensteer_task_update",
        action: "done",
        subject: "Ship it",
      },
    ],
    [
      "a new task, by its message when it has no title",
      tool("opensteer", "opensteer_task_create"),
      { message: "Book the flights\nfor Friday" },
      {
        kind: "home",
        effect: "write",
        name: "opensteer_task_create",
        subject: "Book the flights",
      },
    ],
    [
      "a browser opened fresh",
      tool("opensteer", "browser_session_open"),
      { fresh: true, site: "https://example.com" },
      { kind: "home", effect: "write", name: "browser_session_open", action: "fresh" },
    ],
    [
      "a plugin call",
      tool("opensteer", "plugin_call"),
      { path: "gmail/send" },
      { kind: "integration", effect: "write", action: "call", target: "gmail/send" },
    ],
    [
      "a search for apps on a computer",
      tool("opensteer", "plugin_search"),
      { computerId: "c1", query: "slack" },
      { kind: "tools", effect: "read", action: "apps", target: "slack" },
    ],
    [
      "computer code",
      tool("opensteer", "computer_use"),
      { code: "await app('Slack')" },
      { kind: "computer", effect: "write", action: "code" },
    ],
    [
      "a gateway tool newer than this code, by name only",
      tool("opensteer.integrations", "computer.future"),
      { ref: "igr_secret" },
      { kind: "integration", effect: "write", name: "computer.future" },
    ],
    [
      "a tool nobody knows",
      tool("someone", "frobnicate"),
      { level: "high" },
      { kind: "other", effect: "write", name: "frobnicate", target: "high" },
    ],
    ["a call with no identity", null, { anything: 1 }, { kind: "other", effect: "write" }],
  ])("reads %s", (_, identity, args, expected) => {
    const step = classify(identity, args);
    expect(step).toEqual(expected);
    expect(ToolStepSchema.parse(step)).toEqual(step);
  });

  it("reads a call on an app the Home resolved as a computer step", () => {
    expect(
      classifyToolCall({
        tool: tool("opensteer.integrations", "computer.observe"),
        arguments: {},
        integration: onSlack("observe", "read"),
      }),
    ).toEqual({ kind: "computer", effect: "read", action: "observe" });
    expect(
      classifyToolCall({
        tool: tool("opensteer", "plugin_call"),
        arguments: { arguments: { actions: [{ type: "wait" }, { type: "click" }] } },
        integration: onSlack("act", "write"),
      }),
    ).toEqual({ kind: "computer", effect: "write", action: "click" });
  });

  it("keeps every field inside its bound, however large the call", () => {
    const command = `python3 - <<'PY'\n${"# row\n".repeat(20_000)}PY`;
    const step = classify(tool("codex", "shell"), { command, description: "d".repeat(5_000) });
    expect(step.target?.length).toBe(400);
    expect(step.target?.endsWith("…")).toBe(true);
    expect(step.description?.length).toBe(200);
    const many = classify(tool("codex", "apply_patch"), {
      changes: Array.from({ length: 40 }, (_, i) => ({ path: `${"p".repeat(1_000)}${i}` })),
    });
    expect(many.paths?.length).toBeGreaterThan(1);
    expect(many.paths?.every((path) => path.length <= 400)).toBe(true);
    expect(utf8ByteLength(JSON.stringify(many))).toBeLessThanOrEqual(toolStepMaxBytes);
    expect(ToolStepSchema.safeParse(many).success).toBe(true);
  });

  it("keeps less of words heavy in bytes, so any step fits its bound", () => {
    const escapes = "\u0001".repeat(2_000);
    const wide = "漢".repeat(2_000);
    for (const step of [
      classify(tool("claude", "Bash"), { command: escapes, description: escapes }),
      classify(tool("codex", "apply_patch"), {
        changes: Array.from({ length: 40 }, (_, i) => ({ path: `${wide}${i}` })),
      }),
      classify(tool("opensteer", "opensteer_task_create"), { title: escapes, action: escapes }),
    ]) {
      expect(utf8ByteLength(JSON.stringify(step))).toBeLessThanOrEqual(toolStepMaxBytes);
      expect(ToolStepSchema.safeParse(step).success).toBe(true);
    }
  });

  it("never cuts a word between the halves of one character", () => {
    const step = classify(tool("claude", "Bash"), { command: "😀".repeat(300) });
    expect(step.target?.endsWith("…")).toBe(true);
    expect(step.target).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
  });
});

describe("settleToolStep", () => {
  const site = "https://brex.com";
  const signIn = (name: string, output: unknown, isError = false) =>
    toolCallStep({
      tool: tool("opensteer", name),
      arguments: { site },
      integration: null,
      output: { text: JSON.stringify(output) },
      isError,
    });

  it("keeps how far a sign-in got, never the reference that fills it", () => {
    const ready = signIn("saved_login_request", {
      status: "ready",
      site,
      account: "ops@brex.com",
      loginRef: "lgr_secret",
      requestId: "req_1",
    });
    expect(ready.result).toEqual({
      access: { credential: "login", result: { status: "ready", site, account: "ops@brex.com" } },
    });
    expect(JSON.stringify(ready)).not.toContain("lgr_secret");
  });

  it("keeps a card's outcome without the card", () => {
    const ready = signIn("card_request", {
      status: "ready",
      site,
      cardRef: "crd_secret",
      brand: "Visa",
      lastFour: "4242",
    });
    expect(ready.result).toEqual({
      access: { credential: "card", result: { status: "ready", site } },
    });
    expect(
      signIn("card_request", { status: "unavailable", site, reason: "no-saved-card" }).result,
    ).toEqual({
      access: {
        credential: "card",
        result: { status: "unavailable", site, reason: "no-saved-card" },
      },
    });
  });

  it("keeps a sign-in the person turned down as a call that returned", () => {
    const declined = signIn("saved_login_request", { status: "declined", site });
    expect(declined.result).toEqual({
      access: { credential: "login", result: { status: "declined", site } },
    });
    expect(toolCardStatus({ status: "completed", isError: false, step: declined })).toBe("done");
  });

  it("reads the record an output leads with, before the words an engine adds after it", () => {
    const step = toolCallStep({
      tool: tool("opensteer", "card_request"),
      arguments: { site },
      integration: null,
      output: { text: `${JSON.stringify({ status: "declined", site })}\nThe person declined.` },
    });
    expect(step.result?.access).toEqual({
      credential: "card",
      result: { status: "declined", site },
    });
  });

  it("reads nothing from a failed sign-in or an output it does not know", () => {
    expect(signIn("saved_login_request", { status: "ready", site }, true).result).toBeUndefined();
    expect(signIn("saved_login_request", "not json").result).toBeUndefined();
  });

  it("keeps a computer step's headline, or why it never reached the app", () => {
    const started = classifyToolCall({
      tool: tool("opensteer", "plugin_call"),
      arguments: {},
      integration: onSlack("act", "write"),
    });
    const text = formatComputerUseResultHead({
      appName: "Slack",
      elementCount: 12,
      geometry: { width: 1440, height: 900 },
      performed: [`Clicked "Opensteer"`],
      snapshot: "s1",
      stoppedBecause: null,
      truncated: false,
      windowTitle: null,
    });
    const headline = text.split("\n", 1)[0];
    expect(
      settleToolStep(started, {
        tool: tool("opensteer", "plugin_call"),
        output: { text },
        isError: false,
      }).result,
    ).toEqual({ line: headline });
    expect(
      settleToolStep(started, {
        tool: tool("opensteer", "plugin_call"),
        output: { text: "Slack is not open.\nmore" },
        isError: true,
      }).result,
    ).toEqual({ error: "Slack is not open." });
  });

  it("marks what the engine says was declined, and replaces an earlier settlement", () => {
    const started = classify(tool("codex", "shell"), { command: "rm -rf build" });
    const declined = settleToolStep(started, {
      tool: tool("codex", "shell"),
      output: { text: "" },
      isError: true,
      declined: true,
    });
    expect(declined).toEqual({ ...started, result: { declined: true } });
    expect(
      settleToolStep(declined, {
        tool: tool("codex", "shell"),
        output: { text: "" },
        isError: false,
      }),
    ).toEqual(started);
  });
});

describe("settlesFromOutput", () => {
  it("names every step whose output says more, and no other", () => {
    const reads = [
      classifyToolCall({
        tool: tool("opensteer", "plugin_call"),
        arguments: {},
        integration: onSlack("act", "write"),
      }),
      classify(tool("opensteer", "computer_use"), {}),
      classify(tool("opensteer", "saved_login_request"), { site: "https://brex.com" }),
      classify(tool("opensteer", "card_request"), { site: "https://brex.com" }),
    ];
    const others = [
      classify(tool("codex", "shell"), { command: "pnpm test" }),
      classify(tool("claude", "Read"), { file_path: "a.ts" }),
      classify(tool("opensteer", "tab_list"), {}),
      classify(tool("mcp:linear", "create_issue"), {}),
    ];
    expect(reads.every(settlesFromOutput)).toBe(true);
    expect(others.some(settlesFromOutput)).toBe(false);
    // What the others settle to never depends on what came back.
    const output = { text: JSON.stringify({ status: "ready", site: "https://brex.com" }) };
    for (const started of others)
      for (const isError of [false, true])
        expect(settleToolStep(started, { tool: null, output, isError })).toEqual(
          settleToolStep(started, { tool: null, output: { text: "" }, isError }),
        );
  });
});

describe("toolCardStatus", () => {
  it("says an interrupted call may have run, and never calls it failed or done", () => {
    const step = { result: undefined };
    expect(toolCardStatus({ status: "open", isError: null, step })).toBe("running");
    expect(toolCardStatus({ status: "interrupted", isError: null, step })).toBe("stopped");
    expect(toolCardStatus({ status: "completed", isError: true, step })).toBe("failed");
    expect(toolCardStatus({ status: "completed", isError: false, step: {} })).toBe("done");
  });
});

describe("ToolStepViewSchema", () => {
  it("reads what a newer Home sends as the nearest thing this app knows", () => {
    expect(
      ToolStepViewSchema.parse({
        kind: "hologram",
        effect: "teleport",
        target: "x",
        result: { line: 4, access: { credential: "passkey" } },
      }),
    ).toEqual({ kind: "other", effect: "write", target: "x", result: {} });
  });
});

describe("displayCommand", () => {
  it("unwraps the login shell an engine runs every command in", () => {
    expect(displayCommand(`/bin/zsh -lc "cat '/Applications/Opensteer.app/SKILL.md'"`)).toBe(
      "cat '/Applications/Opensteer.app/SKILL.md'",
    );
    expect(displayCommand(`bash -lc 'rg "foo bar" src'`)).toBe(`rg "foo bar" src`);
    expect(displayCommand(`/bin/bash -c 'echo '\\''hi'\\'''`)).toBe("echo 'hi'");
    expect(displayCommand(`zsh -lc "echo \\"\\$HOME\\""`)).toBe(`echo "$HOME"`);
    expect(displayCommand("sh -c ls -la")).toBe("ls -la");
    expect(displayCommand("  pnpm test  ")).toBe("pnpm test");
    expect(displayCommand("python -c 'print(1)'")).toBe("python -c 'print(1)'");
    // More than one quoted word is more than a script; it is shown as run.
    expect(displayCommand(`sh -c 'echo $0' 'arg'`)).toBe(`'echo $0' 'arg'`);
    expect(displayCommand(`bash -c "echo "hi" there"`)).toBe(`"echo "hi" there"`);
  });
});
