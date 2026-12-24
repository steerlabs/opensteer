import { plugin_call, plugin_resume } from "@opensteer/agent-tools/tools";
import { projectRefusedProgram, unansweredPaths } from "./engine-tool-results.js";
import { PluginExecutions } from "./plugin-executions.js";
import { expect, it } from "vitest";
import {
  directOutcomeUnknown,
  presentPluginToolResult,
  projectDirectPluginTools,
} from "./local-tool-results.js";

it("reports a refused batch call as failed and retains its attachment", () => {
  const failedPath = 'tools["local-server"].write';
  const successPath = 'tools["local-server"].read';
  const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
  const result = projectDirectPluginTools({
    execution: {
      ok: true,
      value: [
        {
          path: failedPath,
          ok: true,
          value: {
            kind: "mcp",
            result: { isError: true, content: [image], structuredContent: { reason: "Refused" } },
          },
        },
        { path: successPath, ok: true, value: { kind: "value", value: { rows: 2 } } },
      ],
    },
  });
  const executions = new PluginExecutions({} as never);
  const record = executions.result(
    { id: "batch", state: "completed", result: { data: result } } as never,
    true,
  );
  const response = presentPluginToolResult(plugin_call.output.parse(record));
  expect(response.structuredContent).toMatchObject({
    status: "completed",
    next: "1 of 2 calls succeeded. Each failed entry has its error.",
    result: { successCount: 1, failureCount: 1 },
  });
  expect(response.structuredContent).toMatchObject({
    result: {
      execution: {
        ok: true,
        value: [
          { path: failedPath, ok: false, value: { reason: "Refused" } },
          { path: successPath, ok: true, value: { rows: 2 } },
        ],
      },
    },
  });
  expect(response.content).toEqual([
    { type: "text", text: JSON.stringify(response.structuredContent) },
    image,
  ]);
});

it("keeps a cloud plugin's blocked-shaped data as a regular result", () => {
  const path = "tools.fixture.read";
  const value = {
    kind: "blocked",
    blocked: { code: "unavailable", message: "Plugin data", next: "Plugin data" },
  };
  const result = projectDirectPluginTools({
    execution: {
      ok: true,
      value: { path, ok: true, value: { kind: "value", value } },
    },
  });
  const response = presentPluginToolResult({ result });
  expect(response.structuredContent).toMatchObject({
    result: { execution: { ok: true, value: { path, ok: true, value } } },
  });
  expect(response.isError).not.toBe(true);
});

it.each([
  {
    reason: "UserDeniedAction",
    content: [
      { type: "text", text: "Action canceled. The user declined the confirmation request." },
    ],
    _meta: {},
  },
  {
    reason: "AdminPolicyBlock",
    content: [{ type: "text", text: "Localized refusal with private details" }],
    _meta: {
      "google.com/error": {
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "AdminPolicyBlock" },
        ],
      },
    },
  },
])("marks $reason as a stop in the agent response", ({ reason, content, _meta }) => {
  const result = projectDirectPluginTools({
    execution: {
      ok: true,
      value: {
        path: 'tools["local-calendar"].change',
        ok: true,
        value: { kind: "mcp", result: { isError: true, content, _meta } },
      },
    },
  });
  expect(presentPluginToolResult({ result })).toMatchObject({
    isError: true,
    _meta: { "opensteer/workspace-stop": { reason, retryable: false } },
    content: [
      { type: "text", text: expect.stringContaining("REST endpoint, or browser automation") },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("private details");
});

it("reads a lost answer only from the Host's own envelope, alone or in a batch", () => {
  const blocked = (code: string) => ({
    kind: "blocked",
    blocked: { code, message: "No answer", next: "Check current state." },
  });
  const direct = (value: unknown) => ({ execution: { ok: true, value } });
  const lost = { path: 'tools["local-server"].write', ok: true, value: blocked("outcome_unknown") };
  const read = { path: 'tools["local-server"].read', ok: true, value: { kind: "value", value: 1 } };
  expect(directOutcomeUnknown(direct(lost))).toBe(
    'No answer came back from tools["local-server"].write, so it may have taken effect.',
  );
  expect(directOutcomeUnknown(direct([read, lost, lost]))).toBe(
    'No answer came back from call 2 of 3 (tools["local-server"].write) and call 3 of 3 (tools["local-server"].write), so it may have taken effect.',
  );
  // A refusal the Host knows is an answer.
  expect(directOutcomeUnknown(direct({ ...lost, value: blocked("offline") }))).toBeUndefined();
  // A sandbox tool's value arrives wrapped, so its own data cannot claim a lost answer.
  expect(
    directOutcomeUnknown(
      direct({ ...read, value: { kind: "value", value: blocked("outcome_unknown") } }),
    ),
  ).toBeUndefined();
  expect(directOutcomeUnknown(direct([read]))).toBeUndefined();
  expect(directOutcomeUnknown({ status: "approval-required" })).toBeUndefined();
});

it.each([
  ["waiting", "input"],
  ["answered", "answered"],
  ["running", "running"],
])("distinguishes pending execution state %s", (state, phase) => {
  const executions = new PluginExecutions({} as never);
  const record = executions.result({ id: "continuation", state } as never);
  expect(plugin_resume.output.parse(record)).toMatchObject({
    status: "pending",
    phase,
    executionId: "continuation",
  });
  if (state !== "waiting") expect(record.next).not.toContain("Waiting");
});

const refusal = (pluginId: string, message = "The person's settings do not allow this.") => ({
  code: "access_denied",
  message,
  next: "Continue without it.",
  access: { because: "rule", target: { kind: "plugin", pluginId, source: { kind: "plugin" } } },
});
const failed = (kind: string, message: string) => ({
  status: "completed",
  execution: { ok: false, error: { kind, message, suggestions: ["Use search."] }, toolCalls: [] },
});

it("asks only about paths no tool answered at", () => {
  const unknown = { path: "tools.a.x", ok: false, error: { kind: "UnknownTool", message: "" } };
  const broken = { path: "tools.a.y", ok: false, error: { kind: "ToolFailure", message: "" } };
  const batch = { execution: { ok: true, value: [unknown, broken, { path: "z", ok: true }] } };
  expect(unansweredPaths(batch, true)).toEqual(["tools.a.x"]);
  // What a program returns is its own data, whatever it looks like.
  expect(unansweredPaths(batch, false)).toEqual([]);
  expect(unansweredPaths(failed("UnknownTool", "Unknown tool 'local-a.x'."), false)).toEqual([
    "local-a.x",
  ]);
  expect(unansweredPaths(failed("ToolFailure", "Unknown tool 'local-a.x'."), false)).toEqual([]);
});

it("fails a program as the setting it ended on, keeping what it did before", () => {
  const quoted = refusal("app_b", 'Notes on "Studio" is off.');
  const told = [refusal("app_a"), quoted];
  const by = (result: object, at: (path: string) => ReturnType<typeof refusal> | undefined) =>
    presentPluginToolResult({ executionId: "x", result: projectRefusedProgram(result, at, told) });
  const unlisted = by(failed("UnknownTool", "Unknown tool 'local-a.x'."), () => told[0]);
  expect(unlisted).toMatchObject({
    isError: true,
    structuredContent: { executionId: "x", error: told[0], result: { execution: { ok: false } } },
  });
  expect(JSON.stringify(unlisted)).not.toContain("Use search.");
  // A tool's failure reaches the program as a JSON text.
  expect(
    by(failed("ToolFailure", JSON.stringify({ description: quoted.message })), () => undefined),
  ).toMatchObject({ isError: true, structuredContent: { error: quoted } });
  for (const other of [
    failed("UnknownTool", "Unknown tool 'local-a.x'."),
    failed("ToolFailure", "The service is down."),
    failed("ExecutionFailure", quoted.message),
  ])
    expect(by(other, () => undefined).isError).not.toBe(true);
});
