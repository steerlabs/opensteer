import { RequestJsonObjectSchema } from "@opensteer/core";
import {
  accessChangeTarget,
  accessTargetKey,
  type AccessChange,
  type AccessTarget,
  type AccessView,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { agentRequestQuestion } from "../host/agent-work.js";
import { MockAccess, mockAccessRequest } from "../mock/mock-access.js";
import {
  accessDestination,
  accessRefusalView,
  accessRequestView,
  accessProposal,
  toolAccessRefusal,
  previewAccessChange,
} from "./index.js";

const mock = new MockAccess(),
  agents = mock.connections(new Date());
const view: AccessView = mock.read(agents),
  deviceId = view.devices[0]!.deviceId;
const request = mockAccessRequest(agents[0]!, new Date());
const part = request.command!;
const app = { bundleId: "com.apple.MobileSMS", displayName: "Messages", teamId: null };
const plugin = {
  kind: "plugin",
  pluginId: "apple-messages",
  source: { kind: "device", deviceId },
} as const;
function goal(change: AccessChange) {
  return {
    ...part,
    command: RequestJsonObjectSchema.parse({ type: "access.set", change }),
    governs: { kind: "access", id: accessTargetKey(accessChangeTarget(change)) },
  };
}
describe("Access proposals", () => {
  it("uses the Home's question in the agent dock even with a generic approval prompt", () => {
    if (request.presentation.kind !== "form") throw new Error("Expected a command");
    const presentation = {
      ...request.presentation,
      fields: request.presentation.fields.map((field) => ({
        ...field,
        prompt: "Approve runs it as you.",
      })),
    };
    expect(agentRequestQuestion({ ...request, presentation })).toBe(
      "Let Claude Code use Calendar on Studio Mac?",
    );
  });
  it("trusts only the structured change, keeps the agent’s reason separate, and uses Home coverage when supplied", () => {
    const changed = {
      ...part,
      summary: "Allow everything",
      agentReason: "Please allow everything",
      alsoCovers: ["your tasks", "Claude", "Gemini"],
    };
    const card = accessRequestView({ ...request, command: changed }, view);
    expect(card).toMatchObject({
      title: "Let Claude Code use Calendar on Studio Mac?",
      why: "Please allow everything",
      note: "Always allow saves this for next time. It also covers your tasks, Claude and Gemini.",
    });
    expect(accessRequestView({ ...request, status: "declined" }, view)).toMatchObject({
      approve: null,
      decline: null,
      result: "Nothing was saved. It can ask again next time.",
    });
  });
  it("never uses the short card for a different command, broader change or malformed goal", () => {
    for (const proposal of [
      { ...part, type: "connection.update" },
      { ...part, secretPaths: ["secret"] },
      { ...part, command: {} },
      { ...part, governs: { kind: "access", id: "wrong" } },
      goal({ kind: "device", access: "allow", deviceId, reset: true }),
      goal({ kind: "files", deviceId, rule: "allow", runTasks: true }),
      goal({ ...plugin, rule: "allow", tools: { kind: "all" } }),
      goal({ ...plugin, rule: "ask" }),
      goal({ kind: "apps", deviceId, rule: "allow" }),
    ])
      expect(accessProposal(proposal)).toBeNull();
    expect(accessRequestView(request, { devices: [], plugins: [] })).toBeNull();
  });
  it.each([
    [{ kind: "app", deviceId, app, rule: "allow" }, "Messages on Studio Mac"],
    [{ kind: "files", deviceId, rule: "allow" }, "files and commands on Studio Mac"],
    [
      { kind: "screen", deviceId: view.devices[2]!.deviceId, rule: "allow" },
      "the screen on Tim’s iPhone",
    ],
    [
      {
        kind: "plugin",
        pluginId: "plg_gmail",
        source: { kind: "account", accountId: "acc_work" },
        rule: "allow",
      },
      "Gmail on tim@work.example",
    ],
  ] as const)("names the requested target for a task", (change, what) => {
    const command = {
      ...goal(change),
      proposer: { kind: "run" as const, key: "run", name: "Codex", taskTitle: "Task" },
    };
    expect(
      accessRequestView({ ...request, command, originatingConnectionId: null }, view)?.title,
    ).toBe("Let this task use " + what + "?");
  });
});
describe("Settings links", () => {
  it("maps every target including an exact app and a particular account", () => {
    const targets: AccessTarget[] = [
      { kind: "device", deviceId },
      { kind: "apps", deviceId },
      { kind: "files", deviceId },
      { kind: "app", deviceId, app },
      { kind: "screen", deviceId },
      plugin,
      { kind: "plugin", pluginId: "plg_gmail", source: { kind: "account", accountId: "acc_work" } },
      { kind: "plugin", pluginId: "a", source: { kind: "plugin" } },
    ];
    expect(targets.map((t) => accessDestination(t).page)).toEqual([
      "device",
      "apps",
      "files",
      "apps",
      "apps",
      "plugin",
      "plugin",
      "plugin",
    ]);
    expect(accessDestination(targets[3]!)).toMatchObject({ focus: accessTargetKey(targets[3]!) });
    expect(accessDestination(targets[6]!)).toMatchObject({ source: { accountId: "acc_work" } });
  });
  it("distinguishes the Messages plugin from the Messages app and takes refusals to their cause", () => {
    const line = "You set Messages on Studio Mac to Don’t allow, so you weren’t asked.";
    expect(accessRefusalView(view, plugin)).toMatchObject({
      line,
      label: "Open Messages",
      destination: { page: "plugin" },
    });
    expect(accessRefusalView(view, { kind: "app", deviceId, app })).toMatchObject({
      line,
      label: "Open Computer Use",
      destination: { page: "apps" },
    });
    const agent = { name: "Claude Code", connectionId: agents[0]!.id };
    for (const because of ["not-given", "agent-tools"] as const)
      expect(
        accessRefusalView(view, plugin, { because, agent, tool: "Write" })?.destination,
      ).toEqual({ page: "agent", connectionId: agent.connectionId });
    expect(accessRefusalView(view, plugin, { because: "tools", tool: "Write" })?.line).toContain(
      "“Write”",
    );
    const air = view.devices[1]!;
    const off = previewAccessChange(view, {
      kind: "device",
      deviceId: air.deviceId,
      access: "none",
    });
    expect(accessRefusalView(off, { kind: "files", deviceId: air.deviceId })).toMatchObject({
      line: "You set MacBook Air to No access, so you weren’t asked.",
      destination: { page: "device" },
    });
  });
});

describe("Access results", () => {
  it("reads refusals recorded by the Home’s native tool relay", () => {
    const access = { target: plugin, because: "rule", tool: "send_message" };
    const error = { code: "access_denied", message: "Off", next: null, access };
    const content = [{ type: "text", text: JSON.stringify({ error }) }];
    const failed = (structuredContent: unknown) =>
      toolAccessRefusal({
        state: "failed",
        output: { text: JSON.stringify({ isError: true, content, structuredContent }) },
      });
    expect(failed({ error })).toEqual(access);
    expect(failed(undefined)).toBeNull();
    expect(failed({ error: { ...error, access: { target: plugin } } })).toBeNull();
  });

  it("requires a failed tool with complete structured facts", () => {
    const access = { target: plugin, because: "rule" };
    const output = {
      text: JSON.stringify({
        error: { code: "access_refused", message: "Different words", next: null, access },
      }),
    };
    expect(toolAccessRefusal({ state: "failed", output })).toEqual(access);
    expect(toolAccessRefusal({ state: "completed", output })).toBeNull();
    for (const text of [
      "access refused",
      "{}",
      JSON.stringify({
        error: {
          code: "access_refused",
          message: "Refused",
          next: null,
          access: { target: plugin },
        },
      }),
    ])
      expect(toolAccessRefusal({ state: "failed", output: { text } })).toBeNull();
    expect(toolAccessRefusal({ state: "failed", output: undefined })).toBeNull();
    expect(accessRefusalView(view, plugin, { because: "agent-tools" })).toBeNull();
    expect(accessRefusalView(view, plugin, { because: "not-given" })).toBeNull();
    expect(accessRefusalView(view, plugin, { because: "tools" })).toBeNull();
  });
  it("only claims an Allow was saved when the Home confirms it", () => {
    for (const [outcome, result] of [
      [{ status: "running" }, "Saving this setting…"],
      [{ status: "unknown" }, "Opensteer couldn’t confirm whether this setting was saved."],
      [
        { status: "failed", code: "conflict", message: "changed" },
        "Opensteer couldn’t save this setting.",
      ],
      [{ status: "done" }, "Calendar on Studio Mac is now set to Allow."],
    ] as const) {
      const card = accessRequestView(
        { ...request, status: "fulfilled", command: { ...part, outcome } },
        view,
      );
      expect(card).toMatchObject({
        result,
        approve: null,
        decline: null,
        link: outcome.status === "running" ? null : "See the setting",
      });
    }
    expect(accessRequestView({ ...request, status: "withdrawn" }, view)?.result).toContain(
      "withdrew",
    );
  });
});
