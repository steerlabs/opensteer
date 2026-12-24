import { createId, harnessUsageLimitFailureCode } from "@opensteer/core";
import type { HarnessEvent, HarnessRunInput, HarnessSessionContext } from "@opensteer/harness";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  materializeOpencodeSkills,
  mergeOpencodeRunConfiguration,
  opencodeAccessModeConfiguration,
  opencodeChildPermissionRules,
  opencodeSessionMcpServerName,
} from "./configuration.js";
import { validateOpencodeModelVariant } from "./credentials.js";
import {
  describeCause,
  harnessFailure,
  isDatabaseLockedMessage,
  OpencodeTransportError,
  parseAnthropicUsageLimit,
  parseUsageLimitResetAt,
  providerFailure,
} from "./failures.js";
import { httpError } from "./http.js";
import {
  decodeEvent,
  fillCompactionRecent,
  historyPage,
  parseHistoryPage,
  type SkippedHistoryItem,
} from "./protocol.js";
import { opencodeToolIdentity, opencodeToolInput } from "./tools.js";
import { OpencodeTurn } from "./turn.js";
import {
  compareOpencodeVersion,
  isSupportedOpencodeVersion,
  opencodeServerCapabilities,
  parseOpencodeVersion,
} from "./version.js";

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
    // OpenCode's own words for a used-up free model sell a subscription nobody here has heard of.
    expect(
      providerFailure(
        {
          type: "provider.free-limit",
          message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go",
        },
        [],
      ),
    ).toMatchObject({
      details: { failureCode: harnessUsageLimitFailureCode },
      message: "The free model is used up for now. Sign in to your own AI to go on.",
    });
  });
});

it.skipIf(process.platform === "win32")(
  "keeps a skill in a folder of its own name, by which OpenCode loads it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-opencode-skills-"));
    try {
      const path = join(root, "plugins");
      await mkdir(path);
      await writeFile(
        join(path, "SKILL.md"),
        "---\nname: plugins\ndescription: Plugins\n---\nBody\n",
      );
      const directory = await materializeOpencodeSkills({
        skills: {
          skills: [{ fullName: "opensteer:plugins", localName: "plugins", path, plugin: null }],
        },
        threadStateDirectory: root,
      } as unknown as HarnessSessionContext);
      expect(await readdir(directory)).toEqual(["opensteer:plugins"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);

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
      { type: "run.context-measured", data: { usedTokens: 10 } },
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

  it("continues streaming live text and reasoning deltas after mid-stream reconnect snapshots", () => {
    const events: HarnessEvent[] = [];
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 1, undefined, (event) => events.push(event), {
      onBudgetExceeded() {},
    });
    const block = { sessionID: "ses_root", assistantMessageID: "msg_stream", ordinal: 0 };

    // 1. Live delta before disconnect.
    turn.textDelta("text", block, "FIRST");
    // 2. Mid-stream reconnect snapshot (done=false) adds " SECOND THIRD".
    turn.textSnapshot("text", block, "FIRST SECOND THIRD", false);
    // 3. Buffered pending replay contains an overlapping " THIRD" plus a new " FOURTH".
    turn.preparePendingReplay([
      {
        type: "session.text.delta",
        data: { ...block, delta: " THIRD" },
      },
      {
        type: "session.text.delta",
        data: { ...block, delta: " FOURTH" },
      },
    ]);
    turn.textDelta("text", block, " THIRD");
    turn.textDelta("text", block, " FOURTH");
    // 4. Subsequent live deltas keep streaming immediately (not frozen!).
    turn.textDelta("text", block, " FIFTH");
    // 5. A stale snapshot behind current live text does not corrupt or freeze.
    turn.textSnapshot("text", block, "FIRST SECOND THIRD", false);
    turn.textDelta("text", block, " SIXTH");
    // 6. Final snapshot completes the message with zero duplication.
    turn.textSnapshot("text", block, "FIRST SECOND THIRD FOURTH FIFTH SIXTH", true);

    expect(
      events.filter((event) => event.type === "assistant.delta").map((event) => event.data.text),
    ).toEqual(["FIRST", " SECOND THIRD", " FOURTH", " FIFTH", " SIXTH"]);
    expect(events.filter((event) => event.type === "assistant.message")).toMatchObject([
      {
        data: {
          content: [{ type: "text", text: "FIRST SECOND THIRD FOURTH FIFTH SIXTH" }],
        },
      },
    ]);
  });

  it("tracks compaction lifecycle events and closes open compaction on interruption", () => {
    const events: HarnessEvent[] = [];
    const run = { runId: createId("run") } as HarnessRunInput;
    const turn = new OpencodeTurn("ses_root", run, 1, undefined, (event) => events.push(event), {
      onBudgetExceeded() {},
    });
    turn.noteCompactionStarted("ses_root", "auto");
    turn.noteCompactionDelta("ses_root");
    turn.noteCompactionEnded("ses_root", "auto");
    turn.noteCompactionStarted("ses_root", "manual");
    turn.endOpenCompaction("stopped");

    expect(events).toEqual([
      { type: "run.compaction", data: { status: "running", reason: "automatic" } },
      { type: "run.compaction", data: { status: "created", reason: "automatic" } },
      { type: "run.compaction", data: { status: "running", reason: "manual" } },
      { type: "run.compaction", data: { status: "stopped", reason: "manual" } },
    ]);
  });
});

describe("OpenCode parity helpers", () => {
  it("validates semver ranges and feature capability gates", () => {
    expect(parseOpencodeVersion("2.5.1")).toEqual({
      major: 2,
      minor: 5,
      patch: 1,
      prerelease: [],
    });
    expect(compareOpencodeVersion("2.2.6", "2.2.5")).toBeGreaterThan(0);
    expect(compareOpencodeVersion("2.5.0-beta.1", "2.5.0")).toBeLessThan(0);
    expect(isSupportedOpencodeVersion("2.0.0")).toBe(true);
    expect(isSupportedOpencodeVersion("2.9.3")).toBe(true);
    expect(isSupportedOpencodeVersion("0.0.0")).toBe(false);
    expect(isSupportedOpencodeVersion("1.18.32")).toBe(false);
    expect(isSupportedOpencodeVersion("3.0.0")).toBe(false);
    expect(isSupportedOpencodeVersion("not-a-version")).toBe(false);

    expect(opencodeServerCapabilities("2.2.0")).toEqual({
      shellApi: false,
      nativeGoals: false,
      dynamicMcpImmediateConnect: false,
      shellJobs: false,
      scriptDiscovery: false,
    });
    expect(opencodeServerCapabilities("2.2.6")).toEqual({
      shellApi: true,
      nativeGoals: true,
      dynamicMcpImmediateConnect: true,
      shellJobs: true,
      scriptDiscovery: false,
    });
    expect(opencodeServerCapabilities("2.5.1")).toEqual({
      shellApi: true,
      nativeGoals: true,
      dynamicMcpImmediateConnect: true,
      shellJobs: true,
      scriptDiscovery: true,
    });
  });

  it("fills missing compaction recent fields and logs skipped unparseable history items", () => {
    expect(
      fillCompactionRecent({
        id: "cmp_1",
        type: "compaction",
        status: "completed",
        time: { created: 1 },
        metadata: { recent: "recent snippet" },
      }),
    ).toMatchObject({ recent: "recent snippet" });
    expect(
      fillCompactionRecent({
        id: "cmp_2",
        type: "compaction",
        status: "running",
        time: { created: 2 },
      }),
    ).toMatchObject({ recent: "" });

    const skipped: SkippedHistoryItem[] = [];
    const parsed = parseHistoryPage(
      {
        data: [
          { id: "cmp_1", type: "compaction", status: "completed", time: { created: 3 } },
          { id: "bad_1", type: "unknown_future_kind", time: { created: 2 } },
          { id: "bad_2", type: "assistant", time: { created: 1 } },
        ],
        cursor: { next: "next_cursor" },
      },
      (item) => skipped.push(item),
    );
    expect(parsed.data).toEqual([
      { id: "cmp_1", type: "compaction", status: "completed", time: { created: 3 }, recent: "" },
    ]);
    expect(parsed.cursor).toEqual({ next: "next_cursor" });
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toMatchObject({ index: 1, id: "bad_1", type: "unknown_future_kind" });
    expect(skipped[1]).toMatchObject({ index: 2, id: "bad_2", type: "assistant" });
  });

  it("retains redacted HTTP error bodies without leaking credentials", () => {
    const jsonErr = httpError(
      400,
      [
        Buffer.from(
          JSON.stringify({
            _tag: "InvalidRequestError",
            message: "Rejected Bearer super-secret-token and custom-secret",
          }),
        ),
      ],
      ["custom-secret"],
    );
    expect(jsonErr.status).toBe(400);
    expect(jsonErr.tag).toBe("InvalidRequestError");
    expect(jsonErr.body).toMatch(/^Rejected Bearer \[redacted\] and \[redacted\]$/iu);
    expect(jsonErr.message).toContain("HTTP 400 (InvalidRequestError)");
    expect(jsonErr.message).not.toContain("super-secret-token");
    expect(jsonErr.message).not.toContain("custom-secret");

    const textErr = httpError(502, [Buffer.from("Upstream gateway error: try again")]);
    expect(textErr.body).toBe("Upstream gateway error: try again");
    expect(textErr.message).toBe("OpenCode returned HTTP 502: Upstream gateway error: try again");

    const tagOnlyErr = httpError(503, [Buffer.from(JSON.stringify({ _tag: "Retryable" }))]);
    expect(tagOnlyErr.body).toBeUndefined();
    expect(tagOnlyErr.message).toBe("OpenCode returned HTTP 503 (Retryable)");
  });

  it("parses Anthropic text usage limits, reset timestamps, and SQLITE_BUSY markers", () => {
    expect(
      parseAnthropicUsageLimit("You've hit your 5-hour limit. Resets at 2026-12-20T00:00:00Z."),
    ).toEqual({ resetAt: "2026-12-20T00:00:00Z" });
    expect(parseAnthropicUsageLimit("Normal provider error")).toBeUndefined();
    expect(parseUsageLimitResetAt(JSON.stringify({ error: { resets_at: 1_766_188_800 } }))).toBe(
      "2025-12-20T00:00:00.000Z",
    );

    const failure = providerFailure(
      {
        type: "provider.error",
        message: "You've hit your weekly limit. Resets at 2026-12-20T00:00:00Z.",
      },
      [],
    );
    expect(failure.details).toEqual({
      failureCode: harnessUsageLimitFailureCode,
      resetAt: "2026-12-20T00:00:00Z",
    });
    expect(failure.retryable).toBe(false);

    expect(isDatabaseLockedMessage("Error: SQLITE_BUSY: database is locked")).toBe(true);
    expect(isDatabaseLockedMessage("database is locked")).toBe(true);
    expect(isDatabaseLockedMessage("normal exit")).toBe(false);
  });

  it("validates model variants against the model's advertised variants set", () => {
    const dropped: Array<{ model: string; variant: string; advertised: readonly string[] }> = [];
    const modelInfo = {
      providerID: "opencode",
      id: "union-alpha",
      variants: [{ id: "low" }, { id: "high" }],
    };
    expect(
      validateOpencodeModelVariant(
        { providerID: "opencode", id: "union-alpha", variant: "high" },
        modelInfo,
        (detail) => dropped.push(detail),
      ),
    ).toEqual({ providerID: "opencode", id: "union-alpha", variant: "high" });
    expect(dropped).toHaveLength(0);

    expect(
      validateOpencodeModelVariant(
        { providerID: "opencode", id: "union-alpha", variant: "xhigh" },
        modelInfo,
        (detail) => dropped.push(detail),
      ),
    ).toEqual({ providerID: "opencode", id: "union-alpha" });
    expect(dropped).toEqual([
      { model: "opencode/union-alpha", variant: "xhigh", advertised: ["low", "high"] },
    ]);
  });

  it("namespaces per-session MCP servers, isolates sibling permissions, and disables background compaction", () => {
    const serverName = opencodeSessionMcpServerName("thr_example_1");
    expect(serverName).toMatch(/^opensteer-[0-9a-f]{16}$/u);
    expect(opencodeToolIdentity(`${serverName}_opensteer_task_read`)).toEqual(
      opencodeToolIdentity("opensteer_opensteer_task_read"),
    );

    const fullAccessRules = opencodeAccessModeConfiguration(
      "full-access",
      [`${serverName}_opensteer_task_read`],
      serverName,
    );
    expect(fullAccessRules).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "opensteer-*", resource: "*", effect: "deny" },
      { action: `${serverName}_*`, resource: "*", effect: "allow" },
    ]);

    expect(JSON.parse(mergeOpencodeRunConfiguration(undefined))).toEqual({
      compaction: { background: false },
    });
    expect(
      JSON.parse(mergeOpencodeRunConfiguration(JSON.stringify({ compaction: { buffer: "15%" } }))),
    ).toEqual({
      compaction: { buffer: "15%", background: false },
    });
  });

  it("decodes compaction and tool progress events", () => {
    for (const sample of [
      { type: "session.compaction.started", data: { sessionID: "ses_root", reason: "auto" } },
      { type: "session.compaction.delta", data: { sessionID: "ses_root", text: "summary..." } },
      {
        type: "session.compaction.ended",
        data: { sessionID: "ses_root", reason: "auto", text: "done" },
      },
      {
        type: "session.compaction.failed",
        data: {
          sessionID: "ses_root",
          reason: "manual",
          error: { type: "compaction.error", message: "failed" },
        },
      },
      {
        type: "session.tool.progress",
        data: {
          sessionID: "ses_root",
          assistantMessageID: "msg_1",
          id: "call_1",
          metadata: { sessionID: "ses_child" },
        },
      },
    ]) {
      expect(decodeEvent(JSON.stringify(sample))).toEqual({ kind: "event", event: sample });
    }
  });
});
