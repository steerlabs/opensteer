import { RequestJsonObjectSchema } from "@opensteer/core";
import { commandReviewFields } from "@opensteer/protocol/command-review";
import {
  accessChangeTarget,
  accessTargetKey,
  type AccessChange,
  type AccessTarget,
  type AccessView,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { agentRequestQuestion } from "../host/agent-work.js";
import {
  mockAccessRequests,
  mockFilesRequest,
  mockWholePluginRequest,
} from "../mock/mock-access.js";
import { mockAccessConnections } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  accessDestination,
  accessRefusalView,
  accessRequestView,
  accessProposal,
  toolAccessRefusal,
  previewAccessChange,
} from "./index.js";

const agents = mockAccessConnections(new Date());
const host = new MockHostClient({ latencyMs: 0, connections: agents });
const view: AccessView = await host.getAccess();
host.dispose();
const { deviceId } = view.devices[0]!;
const phone = view.devices.find((device) => device.name === "Work iPhone")!;
const request = mockAccessRequests(agents[0]!, new Date())[0]!;
const part = request.command!;
const app = { bundleId: "com.apple.MobileSMS", displayName: "Messages", teamId: null };
const plugin = {
  kind: "plugin",
  pluginId: "plg_apple_messages",
  source: { kind: "device", deviceId },
} as const;
function goal(change: AccessChange) {
  const command = RequestJsonObjectSchema.parse({ type: "access.set", change });
  return {
    ...part,
    command,
    words: { lines: [], paths: commandReviewFields(command).map(({ path }) => path) },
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
      "Let “Claude Code” use “Calendar” on “Alex's MacBook Pro”",
    );
    // Any other change an agent proposes is asked in the Home's sentence too.
    const command = {
      ...request.command!,
      type: "connection.update" as const,
      sentence: "Change a connected agent's access: “Claude Code”",
    };
    expect(agentRequestQuestion({ ...request, presentation, command })).toBe(command.sentence);
  });
  it("puts what else would change under the question, as the Home wrote it", () => {
    expect(accessRequestView(request, view)).toMatchObject({ lines: [] });
    expect(accessRequestView(mockFilesRequest(agents[0]!, new Date()), view)).toMatchObject({
      title: "Let this task use files and commands on “Alex's MacBook Pro”?",
      lines: [
        { look: "heading", text: "This would change too" },
        {
          look: "item",
          text: "• Running tasks on “Alex's MacBook Pro” would be allowed without asking",
        },
      ],
      note: "Always allow saves this for next time. It also covers “Codex”.",
      approve: "Always allow",
    });
  });
  it("trusts only the structured change, keeps the agent’s reason separate, and uses Home coverage when supplied", () => {
    const changed = {
      ...part,
      summary: "Allow everything",
      agentReason: "Please allow everything",
      alsoCovers: ["your tasks", "“Claude”", "2 agents called “Gemini”"],
    };
    const card = accessRequestView({ ...request, command: changed }, view);
    expect(card).toMatchObject({
      title: "Let “Claude Code” use “Calendar” on “Alex's MacBook Pro”?",
      why: "Please allow everything",
      note: "Always allow saves this for next time. It also covers your tasks, “Claude” and 2 agents called “Gemini”.",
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
      // The Home had no words for one of its values, or its question was too long to ask.
      {
        ...part,
        words: { lines: [], paths: part.words!.paths.filter((path) => path !== "/change/rule") },
      },
      { ...part, sentence: "Change what agents may use" },
      goal({ kind: "device", access: "allow", deviceId, reset: true }),
      goal({ kind: "files", deviceId, rule: "allow", runTasks: true }),
      goal({ ...plugin, rule: "allow", tools: { kind: "all" } }),
      goal({ ...plugin, rule: "ask" }),
      goal({ kind: "apps", deviceId, rule: "allow" }),
    ])
      expect(accessProposal(proposal)).toBeNull();
  });
  it("asks the same question of a thing the settings have no row for, or can't be read for", () => {
    const task = mockAccessRequests(agents[0]!, new Date())[1]!;
    for (const ask of [request, task, mockFilesRequest(agents[0]!, new Date())]) {
      const card = accessRequestView(ask, view);
      expect(card).toMatchObject({ approve: "Always allow", result: null });
      for (const unread of [{ devices: [], plugins: [] }, null]) {
        expect(accessRequestView(ask, unread)).toEqual(card);
        // It came true, whatever the thing is called.
        const command = { ...ask.command!, outcome: { status: "done" as const } };
        expect(accessRequestView({ ...ask, status: "fulfilled", command }, unread)).toMatchObject({
          result: "This is now set to Allow.",
          link: null,
        });
      }
    }
  });
  it("asks for a whole plugin that has accounts, and says what the plugin is set to", () => {
    const ask = mockWholePluginRequest(agents[0]!, new Date());
    const card = accessRequestView(ask, view);
    expect(card).toMatchObject({
      title: "Let this task use “Gmail”?",
      approve: "Always allow",
      note: "Always allow saves this for next time. It also covers “Codex”.",
    });
    const command = { ...ask.command!, outcome: { status: "done" as const } };
    expect(accessRequestView({ ...ask, status: "fulfilled", command }, view)).toMatchObject({
      result: "Gmail is now set to Allow.",
      link: "See the setting",
    });
    /** With this many of its accounts on Don't allow, as Settings can leave it. */
    const refused = (accounts: number) => ({
      ...view,
      plugins: view.plugins.map((row) =>
        row.pluginId === "plg_gmail"
          ? {
              ...row,
              sources: row.sources.map((source, index) =>
                index < accounts ? { ...source, decision: "refuse" as const } : source,
              ),
            }
          : row,
      ),
    });
    const closed = {
      ...ask,
      status: "cancelled" as const,
      cancellationReason: "authority-revoked" as const,
    };
    expect(accessRequestView(closed, refused(2))).toMatchObject({
      result: "Gmail is now set to Don’t allow.",
      link: "See the setting",
    });
    expect(accessRequestView(closed, refused(1))?.result).toBe(
      "This request was cancelled. It saved nothing.",
    );
    const whole = { kind: "plugin", pluginId: "plg_gmail", source: { kind: "plugin" } } as const;
    expect(accessRefusalView(refused(2), whole)).toMatchObject({
      line: "You set Gmail to Don’t allow, so you weren’t asked.",
      label: "Open Gmail",
    });
  });
  it("explains control once, including when an older Home sends only the question", () => {
    const ask = (change: AccessChange, lines: string[] = [], suffix = "") => {
      const base = goal(change);
      const command = {
        ...base,
        sentence: "Let this task use the app" + suffix,
        words: { ...base.words, lines },
      };
      return accessRequestView({ ...request, command }, view)?.lines.map((line) => line.text);
    };
    const browser = {
      kind: "app",
      deviceId,
      app: { ...app, bundleId: "com.apple.Safari" },
      rule: "allow",
    } as const;
    const notice =
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.";
    expect(ask(browser)).toEqual([notice]);
    expect(ask(browser, [notice])).toEqual([notice]);
    expect(ask(browser, [], ", only to look at")).toEqual([]);
    expect(ask({ ...browser, app })).toEqual([notice]);
    const screen = { kind: "screen", deviceId: phone.deviceId, rule: "allow" } as const;
    expect(ask({ ...screen, tools: { kind: "selected", names: ["observe"] } })).toEqual([]);
    expect(ask(screen, [], ", with only these of its tools: “observe”")).toEqual([]);
    expect(ask(screen, [], ", with none of its tools")).toEqual([]);
    expect(ask(screen, [], " on “Phone, with only these of its tools: none”")).toEqual([
      "It sees the whole screen and taps as you, in every app.",
    ]);
    expect(ask(screen, [], ", with only these of its tools: “act”")).toEqual([
      "It sees the whole screen and taps as you, in every app.",
    ]);
    expect(ask({ ...screen, tools: { kind: "selected", names: ["act"] } })).toEqual([
      "It sees the whole screen and taps as you, in every app.",
    ]);
    expect(ask(screen)).toEqual(["It sees the whole screen and taps as you, in every app."]);
  });
  it("asks in the Home's own words, whatever this client would call the thing", () => {
    const command = {
      ...goal({ kind: "app", deviceId, app, rule: "allow" }),
      sentence: "Let this task use “Messages” (com.apple.MobileSMS, no team ID) on “Mac mini”",
      proposer: { kind: "run" as const, key: "run", name: "Codex", taskTitle: "Task" },
    };
    expect(accessRequestView({ ...request, command }, view)?.title).toBe(`${command.sentence}?`);
  });
});
describe("Settings links", () => {
  it("maps every target including an exact app and a particular account", () => {
    const targets: AccessTarget[] = [
      { kind: "device", deviceId },
      { kind: "apps", deviceId },
      { kind: "files", deviceId },
      { kind: "app", deviceId, app },
      { kind: "screen", deviceId: phone.deviceId },
      plugin,
      { kind: "plugin", pluginId: "plg_gmail", source: { kind: "account", accountId: "acc_work" } },
      { kind: "plugin", pluginId: "a", source: { kind: "plugin" } },
    ];
    expect(targets.map((t) => accessDestination(t).page)).toEqual([
      "device",
      "apps",
      "files",
      "apps",
      "device",
      "plugin",
      "plugin",
      "plugin",
    ]);
    expect(accessDestination(targets[3]!)).toMatchObject({ focus: accessTargetKey(targets[3]!) });
    expect(accessDestination(targets[4]!)).toMatchObject({ focus: "screen" });
    expect(accessDestination(targets[6]!)).toMatchObject({ source: { accountId: "acc_work" } });
  });
  it("distinguishes the Messages plugin from the Messages app and takes refusals to their cause", () => {
    const line = "You set Messages on Mac mini to Don’t allow, so you weren’t asked.";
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
      line: "You set Alex's MacBook Pro to No access, so you weren’t asked.",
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
      [{ status: "done" }, "Calendar on Alex's MacBook Pro is now set to Allow."],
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
  it("says what holds now where Settings closed the question", () => {
    const { target: calendar } = accessRequestView(request, view)!;
    const task = mockAccessRequests(agents[0]!, new Date())[1]!;
    const { target: keynote } = accessRequestView(task, view)!;
    if (calendar.kind !== "plugin" || keynote.kind !== "app") throw new Error("Other asks");
    const mac = "Alex's MacBook Pro";
    const { deviceId } = keynote;
    const files = { kind: "files", deviceId } as const;
    const about = (change: AccessChange) => ({ ...task, command: goal(change) });
    const closed = (ask: typeof request, now: AccessView, reason = "authority-revoked") =>
      accessRequestView(
        { ...ask, status: "cancelled", cancellationReason: reason as "authority-revoked" },
        now,
      )!;
    const after = (change: AccessChange) => previewAccessChange(view, change);
    for (const [ask, change, result] of [
      [request, { ...calendar, rule: "refuse" }, `Calendar on ${mac} is now set to Don’t allow.`],
      [task, { ...keynote, rule: "refuse" }, `Keynote on ${mac} is now set to Don’t allow.`],
      [
        task,
        { kind: "apps", deviceId, rule: "refuse" },
        `Computer Use on ${mac} is now set to Don’t allow.`,
      ],
      [task, { kind: "device", deviceId, access: "none" }, `${mac} is now set to No access.`],
      [
        about({ ...files, rule: "allow" }),
        { ...files, rule: "refuse" },
        `Files and commands on ${mac} are now set to Don’t allow.`,
      ],
      [
        about({ ...files, rule: "allow" }),
        { ...files, rule: "selected" },
        `Files and commands on ${mac} are now set to Specific folders.`,
      ],
    ] as [typeof request, AccessChange, string][])
      expect(closed(ask, after(change)), result).toMatchObject({ result, link: "See the setting" });
    // Closed for another reason, or asked about again since: only that it saved nothing.
    const cancelled = "This request was cancelled. It saved nothing.";
    const refused = after({ ...calendar, rule: "refuse" });
    expect(closed(request, refused, "run-ended")).toMatchObject({ result: cancelled, link: null });
    expect(closed(request, view)).toMatchObject({ result: cancelled, link: null });
  });
  it("says of Not now what the Home holds whoever asked to", () => {
    const declined = (ask: typeof request, terms: object = {}) =>
      accessRequestView(
        { ...ask, status: "declined", command: { ...ask.command!, ...terms } },
        view,
      )?.result;
    const task = mockAccessRequests(agents[0]!, new Date())[1]!;
    // A task's next turn may ask again, and so may a connected agent whenever it needs the thing.
    expect(declined(task)).toBe("Nothing was saved. This task goes on without it for now.");
    expect(declined(request)).toBe("Nothing was saved. It can ask again next time.");
    // What it proposed itself is remembered.
    expect(declined(request, { fromCall: undefined })).toBe(
      "Nothing was saved. The same request gets a no for a day.",
    );
  });
});
