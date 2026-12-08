import { createId } from "@opensteer/core";
import type { HarnessEvent, HarnessRunInput } from "@opensteer/harness";
import { describe, expect, it } from "vitest";
import { opencodeAccessModeConfiguration, opencodeChildPermissionRules } from "./configuration.js";
import {
  describeCause,
  harnessFailure,
  OpencodeTransportError,
  providerFailure,
} from "./failures.js";
import { decodeEvent, historyPage } from "./protocol.js";
import { opencodeToolIdentity, opencodeToolInput } from "./tools.js";
import { OpencodeTurn } from "./turn.js";

describe("OpenCode protocol", () => {
  it.each([
    { type: "server.connected", data: { stream: "16ef98f7-9096-4dc4-8f8b-9fdb76124e74" } },
    {
      type: "session.execution.interrupted",
      data: { sessionID: "ses_root", reason: "superseded" },
    },
    {
      type: "permission.asked",
      data: {
        id: "per_fixture",
        sessionID: "ses_root",
        action: "shell",
        resources: ["echo fixture"],
        source: { type: "tool", messageID: "msg_1", id: "call_1" },
      },
    },
    {
      type: "session.tool.failed",
      data: {
        id: "call_1",
        assistantMessageID: "msg_1",
        sessionID: "ses_root",
        error: { type: "permission.rejected", message: "Try something else" },
      },
    },
    { type: "form.replied", data: { id: "frm_1", sessionID: "ses_root", answer: { q0: "Blue" } } },
  ])("decodes $type and retains unknown fields", (sample) => {
    const event = { id: "evt_1", ...sample, future: true };
    expect(decodeEvent(JSON.stringify(event))).toEqual({ kind: "event", event });
  });

  it("uses minimal execution envelopes to request reconciliation", () => {
    expect(
      decodeEvent(
        JSON.stringify({
          type: "session.execution.failed",
          data: { sessionID: "ses_root", error: { type: "unknown" } },
        }),
      ),
    ).toEqual({
      kind: "unreadable-terminal",
      sessionID: "ses_root",
      type: "session.execution.failed",
    });
    expect(
      decodeEvent(
        JSON.stringify({
          type: "session.execution.started",
          durable: "bad",
          data: { sessionID: "ses_root" },
        }),
      ),
    ).toEqual({
      kind: "unreadable-started",
      sessionID: "ses_root",
      type: "session.execution.started",
    });
    expect(decodeEvent('{"type":"session.future"}')).toMatchObject({
      kind: "skip",
      type: "session.future",
    });
    expect(decodeEvent("<html>")).toMatchObject({ kind: "skip" });
  });

  it("keeps tool-step identities and adapts v2 inputs", () => {
    expect(opencodeToolIdentity("shell")).toEqual({ namespace: "opencode", name: "bash" });
    expect(opencodeToolIdentity("subagent")).toEqual({ namespace: "opencode", name: "task" });
    expect(opencodeToolIdentity("opensteer_opensteer_task_read").name).toBe("opensteer_task_read");
    expect(
      opencodeToolInput("subagent", {
        agent: "general",
        prompt: "Review",
        description: "Review code",
      }),
    ).toEqual({
      subagent_type: "general",
      prompt: "Review",
      description: "Review code",
    });
    expect(
      opencodeToolInput("edit", { path: "/workspace/a", oldString: "a", newString: "b" }),
    ).toEqual({
      filePath: "/workspace/a",
      oldString: "a",
      newString: "b",
    });
    expect(opencodeToolInput("write", { path: "/workspace/a", content: "File" })).toEqual({
      filePath: "/workspace/a",
      content: "File",
    });
  });

  it("keeps valid history and its pagination cursor around unrecognized items", () => {
    const valid = { id: "msg_valid", type: "user", time: { created: 2 }, text: "prompt" };
    expect(
      historyPage.parse({
        data: [
          { id: "msg_future", type: "future", time: { created: 3 } },
          valid,
          { id: "msg_incomplete", type: "assistant", time: { created: 1 } },
        ],
        cursor: { next: "next" },
      }),
    ).toEqual({ data: [valid], cursor: { next: "next" } });
  });

  it("renders nested causes and redacts Basic, bearer and provider credentials", () => {
    const cause = Object.assign(new Error("Read failed; Authorization: Basic base64"), {
      code: "ECONNRESET",
    });
    const wire = new OpencodeTransportError("Terminated with key fixture-key", { cause });
    expect(describeCause(wire)).toContain("Read failed; Authorization: Basic base64 (ECONNRESET)");
    expect(harnessFailure(wire, "Stream failed", ["fixture-key"]).message).toMatch(
      /^Stream failed: Terminated with key \[redacted\]: Read failed; Authorization: \[redacted\] \(ECONNRESET\)$/iu,
    );
    expect(
      providerFailure({ type: "provider.quota", status: 402, message: "Payment required" }, [])
        .details,
    ).toBeUndefined();
  });
});

describe("OpenCode access modes", () => {
  it.each([
    ["approval-required", "ask", "ask", "ask"],
    ["auto-accept-edits", "ask", "allow", "ask"],
    ["full-access", "allow", "allow", "allow"],
  ] as const)("uses last-match-wins rules for %s", (mode, fallback, edit, shell) => {
    const rules = opencodeAccessModeConfiguration(mode, ["opensteer_read_test"]);
    const effect = (action: string) =>
      rules.findLast((rule) => rule.action === action || rule.action === "*")?.effect;
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: fallback });
    expect(
      ["question", "read", "glob", "grep", "skill", "subagent", "opensteer_read_test"].map(effect),
    ).toEqual(Array(7).fill("allow"));
    expect(effect("edit")).toBe(edit);
    expect(effect("write")).toBe(edit);
    expect(effect("shell")).toBe(shell);
    expect(effect("unknown")).toBe(fallback);
    expect(
      opencodeChildPermissionRules(
        rules,
        [
          { action: "shell", resource: "*", effect: "allow" },
          { action: "subagent", resource: "*", effect: "deny" },
        ],
        [],
      ),
    ).toEqual([...rules, { action: "subagent", resource: "*", effect: "deny" }]);
  });
});

describe("OpenCode turn holds", () => {
  it("gives each lost job report its own five-second grace period", () => {
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 0, undefined, () => undefined, {
      onBudgetExceeded() {},
    });
    const completedJob = {
      sessionID: turn.root,
      kind: "subagent",
      status: "completed",
      time: { started: 0 },
    };
    turn.delivered = true;
    turn.outcome = { status: "completed" };
    turn.noteJob({ ...completedJob, id: "A" }, 0);
    expect(turn.firstUnreportedJobEnd).toBe(0);
    turn.noteSynthetic(turn.root, "report_A", { source: "subagent", childID: "A" });
    expect(turn.waitingForReports).toBe(false);
    turn.noteJob({ ...completedJob, id: "B" }, 4_900);
    turn.releaseLostReports(5_000, 5_000);
    expect(turn.canSettle).toBe(false);
    expect(turn.firstUnreportedJobEnd).toBe(4_900);
    turn.releaseLostReports(9_900, 5_000);
    expect(turn.canSettle).toBe(true);
  });

  it("leaves streaming tool input and in-flight usage open, and marks history tool errors", () => {
    const events: HarnessEvent[] = [];
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 1, undefined, (event) => events.push(event), {
      onBudgetExceeded() {},
    });
    const block = { type: "tool", id: "call_shell", name: "shell" };
    const message = { type: "assistant", id: "msg_tool" } as const;
    const tokens = { input: 6, output: 4, reasoning: 0, cache: { read: 0, write: 0 } };
    turn.backfillMessage(turn.root, {
      ...message,
      time: { created: 1 },
      tokens: { ...tokens, input: 1 },
      content: [{ ...block, state: { status: "streaming", input: { command: "ech" } } }],
    });
    expect(events).toEqual([]);
    expect(turn.usage()).toBeUndefined();
    turn.backfillMessage(turn.root, {
      ...message,
      time: { created: 1, completed: 2 },
      tokens,
      content: [{ ...block, state: { status: "error", input: { command: "echo complete" } } }],
    });
    expect(turn.usage()).toMatchObject({ inputTokens: 6 });
    expect(events).toMatchObject([
      { type: "tool.started", data: { arguments: { command: "echo complete" } } },
      { type: "tool.completed", data: { isError: true } },
    ]);
  });
  it("reconciles text and reasoning ordinals independently", () => {
    const events: HarnessEvent[] = [];
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 1, undefined, (event) => events.push(event), {
      onBudgetExceeded() {},
    });
    const block = { sessionID: "ses_root", assistantMessageID: "msg_fixture", ordinal: 0 };
    turn.textDelta("reasoning", block, "Plan");
    turn.textDelta("text", block, "First");
    turn.backfillMessage("ses_root", {
      id: "msg_fixture",
      type: "assistant",
      time: { created: 1, completed: 2 },
      content: [
        { type: "reasoning", text: "Plan" },
        { type: "text", text: "First second" },
      ],
    });
    expect(
      events.filter((event) => event.type === "assistant.delta").map((event) => event.data.text),
    ).toEqual(["First", " second"]);
    expect(events.filter((event) => event.type === "assistant.message")).toHaveLength(1);
  });

  it.each([
    "ready",
    "undelivered",
    "sending",
    "execution",
    "steer",
    "job",
    "report",
    "wake",
  ] as const)("gates terminal publication with %s state", (state) => {
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 1, undefined, () => undefined, {
      onBudgetExceeded() {},
    });
    turn.outcome = { status: "completed" };
    turn.delivered = state !== "undelivered";
    turn.sending = state === "sending";
    turn.executionOpen = state === "execution";
    if (state === "steer") turn.steers.set("msg_pending", { delivery: "accepted" });
    if (state === "job" || state === "report" || state === "wake") {
      turn.noteJob({
        id: "ses_child",
        sessionID: "ses_root",
        childSessionID: "ses_child",
        kind: "subagent",
        status: state === "job" ? "running" : "completed",
        time: { started: 1 },
      });
    }
    if (state === "wake")
      turn.noteSynthetic(
        "ses_root",
        "msg_wake",
        { source: "subagent", childID: "ses_child" },
        "Finished",
        true,
      );
    expect(turn.canSettle).toBe(state === "ready");
  });

  it("reopens a child node when recovery sees a new invocation for a completed child session", () => {
    const events: HarnessEvent[] = [];
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 1, undefined, (event) => events.push(event), {
      onBudgetExceeded() {},
    });
    turn.addChild("ses_child", "ses_root");
    turn.noteJob({
      id: "job_1",
      sessionID: "ses_root",
      childSessionID: "ses_child",
      kind: "subagent",
      status: "completed",
      time: { started: 10 },
    });
    const firstNode = turn.nodes.nodeId("ses_child");
    expect(firstNode).toBeTruthy();
    turn.finishChild("ses_child", "completed");
    expect(turn.nodes.nodeId("ses_child")).toBeUndefined();

    // Re-observing the already completed job does not reopen the finished card.
    turn.noteJob({
      id: "job_1",
      sessionID: "ses_root",
      childSessionID: "ses_child",
      kind: "subagent",
      status: "completed",
      time: { started: 10 },
    });
    expect(turn.nodes.nodeId("ses_child")).toBeUndefined();

    // A new invocation of the same child session during a gap reopens a fresh card.
    turn.noteJob({
      id: "job_2",
      sessionID: "ses_root",
      childSessionID: "ses_child",
      kind: "subagent",
      status: "running",
      title: "Second pass",
      time: { started: 20 },
    });
    const secondNode = turn.nodes.nodeId("ses_child");
    expect(secondNode).toBeTruthy();
    expect(secondNode).not.toBe(firstNode);
    turn.finishChild("ses_child", "completed");
    expect(events.filter((event) => event.type === "node.completed")).toHaveLength(2);
  });
});
