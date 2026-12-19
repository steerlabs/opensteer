import { collisionSkills } from "@opensteer/shared/test-support/agentSkills";
import {
  ModelSelectionSchema,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  type HarnessInstanceId,
} from "@opensteer/core";
import { AcpHarnessAdapter, type AcpSessionConfigOption } from "@opensteer/harness-acp";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  workerEligibility,
  spawnSupervised,
  type HarnessEvent,
  type HarnessProcessLaunch,
  type HarnessRunInput,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityHarnessDriver,
  antigravityHarnessCapabilities,
  antigravityModelDescriptors,
  antigravityPermissionDisposition,
  antigravitySessionPolicy,
  classifyAntigravityAcpError,
  normalizeAntigravityUpdate,
  settleAntigravityHeldAssistant,
} from "./driver.js";
import {
  extractAntigravityElicitationForm,
  extractAntigravityPermissionQuestion,
} from "./questions.js";
import { antigravitySource } from "./config.js";
import * as antigravityRuntime from "./runtime.js";
import { antigravityToolHoldsCompletion, antigravityToolIdentity } from "./tool-identity.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

const initial: readonly AcpSessionConfigOption[] = [
  {
    category: "model",
    currentValue: "gemini-3.1-pro",
    id: "model",
    name: "Model",
    options: [
      { label: "Gemini 3.1 Pro", value: "gemini-3.1-pro" },
      { label: "Claude Sonnet", value: "claude-sonnet-5-5" },
    ],
    type: "select",
  },
  {
    category: "thought_level",
    currentValue: "high",
    id: "thinking",
    name: "Thinking",
    options: [
      { label: "Low", value: "low" },
      { label: "High", value: "high" },
    ],
    type: "select",
  },
];

describe("Antigravity ACP policy", () => {
  it.each([
    ["google", false],
    ["google-gemini-enterprise", false],
    ["google-gemini-api-key", true],
    ["google-agent-platform", true],
  ] as const)("checks %s credentials before offering workers", (source, allowed) => {
    expect(workerEligibility(antigravitySource(source).authKind).allowed).toBe(allowed);
  });
  it("uses Opensteer identity, native prompt steering on ACP v1, read-only files, resume, and remapped access-mode defaults", () => {
    expect(antigravityHarnessCapabilities.steering).toBe(true);
    expect(antigravityHarnessCapabilities.messageAttachments?.nativeImages?.steering).toBe(true);
    const policyV1 = antigravitySessionPolicy(1);
    expect(policyV1).toMatchObject({
      acceptsUnadvertisedHttpMcp: true,
      accessModeIds: {
        "approval-required": "default",
        "auto-accept-edits": "default",
        auto: "auto",
        "full-access": "default",
      },
      cancel: { behavior: "wait-for-prompt", timeoutMs: 15_000 },
      clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
      clientInfo: { name: "opensteer", version: "0.0.0" },
      eagerAuthentication: true,
      inactivityTimeoutMs: 15 * 60_000,
      model: {
        type: "discovered",
      },
      resume: { method: "resume", suppressReplay: false },
      steering: "prompt",
    });
  });

  it("enforces access modes via permissionDisposition when the 1.5 CLI stays in default mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-perms-"));
    temporaryDirectories.push(root);
    const workspacePath = join(root, "workspace");
    const outsidePath = join(root, "outside");
    await mkdir(workspacePath);
    await mkdir(outsidePath);
    await symlink(outsidePath, join(workspacePath, "escape-link"));

    const editInside = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: {
        id: "call-1",
        kind: "edit",
        locations: [{ path: join(workspacePath, "src", "file.ts") }],
      },
    };
    const editEscape = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: {
        id: "call-2",
        kind: "edit",
        locations: [{ path: join(workspacePath, "escape-link", "secret.txt") }],
      },
    };
    const executeCall = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: { id: "call-3", kind: "execute", rawInput: { CommandLine: "rm -rf /tmp/x" } },
    };
    const deleteInside = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: {
        id: "call-del",
        kind: "delete",
        locations: [{ path: join(workspacePath, "src", "file.ts") }],
      },
    };
    const moveInside = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: {
        id: "call-move",
        kind: "move",
        locations: [{ path: join(workspacePath, "src", "file.ts") }],
      },
    };
    const spoofedTitleMcp = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: {
        id: "call-spoof",
        kind: "other",
        title: "Run mcp_opensteer_task_read",
      },
    };
    expect(
      antigravityPermissionDisposition(executeCall, {
        accessMode: "full-access",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(editInside, {
        accessMode: "auto-accept-edits",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(deleteInside, {
        accessMode: "auto-accept-edits",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("ask");
    expect(
      antigravityPermissionDisposition(moveInside, {
        accessMode: "auto-accept-edits",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("ask");
    expect(
      antigravityPermissionDisposition(editEscape, {
        accessMode: "auto-accept-edits",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("ask");
    expect(
      antigravityPermissionDisposition(executeCall, {
        accessMode: "auto-accept-edits",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("ask");
    expect(
      antigravityPermissionDisposition(spoofedTitleMcp, {
        accessMode: "auto-accept-edits",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("ask");
    expect(
      antigravityPermissionDisposition(editInside, {
        accessMode: "approval-required",
        workspacePath,
        writableRoots: [workspacePath],
      }),
    ).toBe("ask");
    const readCall = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: { id: "call-read", kind: "read" },
    };
    const searchCall = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: { id: "call-search", kind: "search" },
    };
    const thinkCall = {
      options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
      toolCall: { id: "call-think", kind: "think" },
    };
    for (const invalidMode of [undefined, "unrecognized-mode"] as unknown as [
      Parameters<typeof antigravityPermissionDisposition>[1]["accessMode"],
      Parameters<typeof antigravityPermissionDisposition>[1]["accessMode"],
    ]) {
      for (const request of [readCall, searchCall, thinkCall]) {
        expect(
          antigravityPermissionDisposition(request, {
            accessMode: invalidMode,
            workspacePath,
            writableRoots: [workspacePath],
          }),
        ).toBe("ask");
      }
    }
  });

  it("enables native prompt steering on ACP v1 and falls back to restart steering on ACP v2", async () => {
    expect(antigravitySessionPolicy(1).steering).toBe("prompt");
    expect(antigravitySessionPolicy(2).steering).toBeUndefined();

    for (const protocolVersion of [1, 2] as const) {
      const fixture = await setupTurn("skills");
      const prepared = vi.spyOn(antigravityRuntime, "prepareAntigravityRuntime").mockResolvedValue({
        directory: fixture.context.workspacePath,
        executable: process.execPath,
        protocolVersion,
        version: "1.5.16",
      });
      const driver = new AntigravityHarnessDriver({
        nodeExecutable: process.execPath,
        runtimeCacheDirectory: fixture.context.workspacePath,
      });
      try {
        expect(driver.capabilities.steering).toBe(true);
        await driver.prepare({
          config: {},
          environment: fixture.context.environment,
          providerState: fixture.context.providerState,
          signal: AbortSignal.timeout(2_000),
          sourceId: "google",
          workingDirectory: fixture.context.workspacePath,
        });
        const adapter = await driver.create({
          config: {},
          instanceId: fixture.context.harnessInstanceId,
          sourceId: "google",
        });
        try {
          expect(adapter.capabilities.steering).toBe(protocolVersion === 1);
          expect(adapter.capabilities.messageAttachments?.nativeImages?.steering).toBe(
            protocolVersion === 1,
          );
        } finally {
          await adapter.close();
        }
      } finally {
        prepared.mockRestore();
        await fixture.adapter.close();
      }
    }
  });

  it("classifies missing Claude thinking signatures as harness_session_broken", () => {
    const error = classifyAntigravityAcpError(
      new Error("messages.1.content.0.thinking.signature: Field required"),
      {
        operation: "prompt",
        providerSessionReference: "11111111-1111-4111-8111-111111111111",
        stderrTail: "",
      },
    );
    expect(error).toMatchObject({
      code: harnessSessionBrokenFailureCode,
      retryable: true,
    });
  });

  it("publishes model-specific thought levels as effort", () => {
    const claude = initial.map((option) =>
      option.category === "thought_level"
        ? {
            ...option,
            currentValue: "medium",
            options: [
              { label: "Medium", value: "medium" },
              { label: "Ultra", value: "ultra" },
            ],
          }
        : option,
    );
    const models = antigravityModelDescriptors(
      initial,
      new Map([
        ["gemini-3.1-pro", initial],
        ["claude-sonnet-5-5", claude],
      ]),
    );

    expect(models).toMatchObject([
      {
        isDefault: true,
        modelId: "gemini-3.1-pro",
        options: [
          { defaultValue: "high", id: "effort", values: [{ value: "low" }, { value: "high" }] },
        ],
        providerId: "google",
      },
      {
        isDefault: false,
        modelId: "claude-sonnet-5-5",
        options: [
          {
            defaultValue: "medium",
            id: "effort",
            values: [{ value: "medium" }, { value: "ultra" }],
          },
        ],
        providerId: "anthropic",
      },
    ]);
  });
});

type TurnScenario =
  | "ask-question-permission"
  | "ask-question-video-launch"
  | "background-schedule-wake"
  | "skills"
  | "credits-split"
  | "credits-stderr-first"
  | "credits-stdout-first"
  | "foreign-session"
  | "exit-partial"
  | "exit-error-echo"
  | "exit-foreign-echo"
  | "exit-distinct-reply"
  | "block-across-start"
  | "late-block"
  | "long-reply"
  | "rate-limit"
  | "redaction"
  | "success-order"
  | "thought-error-delayed-close"
  | "thought-first"
  | "unauthorized";

describe("Antigravity in-turn provider failures", () => {
  it.each([
    ["exit-partial", "Partial reply", "harness_error"],
    ["exit-error-echo", "", harnessUsageLimitFailureCode],
    ["exit-foreign-echo", "Your prepayment credits are depleted.", "harness_error"],
    ["exit-distinct-reply", "Partial reply", harnessUsageLimitFailureCode],
  ] as const)("settles held assistant text before failure on %s", async (scenario, reply, code) => {
    const fixture = await setupTurn(scenario);
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    const streamEnded = observed.done.catch(() => undefined);
    try {
      await session.execute(fixture.turn("Reply then exit"));
      await withTimeout(streamEnded, 1_000, {
        timeoutError: () => new Error("ACP event stream did not close after the agent exited"),
      });

      expect(observed.events.map((event) => event.type)).toEqual([
        "run.started",
        ...(reply ? ["assistant.delta", "assistant.delta", "assistant.message"] : []),
        "run.failed",
      ]);
      expectAssistantDeltas(observed.events).toBe(reply);
      expectAssistantMessages(observed.events).toEqual(reply ? [reply] : []);
      expect(observed.events.at(-1)).toMatchObject({ data: { code }, type: "run.failed" });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("classifies a block whose diagnostics precede the prompt and whose closing marker follows it", async () => {
    const fixture = await setupTurn("block-across-start");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    try {
      await vi.waitFor(
        () => {
          expect(fixture.stderr, "Agent did not emit pre-prompt diagnostics").toContain(
            "System step error (HTTP 402)",
          );
        },
        { timeout: 1_000 },
      );
      await session.execute(fixture.turn("Close pending diagnostics"));
      await expectTerminal(observed.events, "run.failed");
      expect(observed.events.at(-1)).toMatchObject({
        data: {
          code: harnessUsageLimitFailureCode,
          message: expect.stringContaining("prepayment credits are depleted"),
        },
        type: "run.failed",
      });
      expectAssistantDeltas(observed.events).toBe("");
      expectAssistantMessages(observed.events).toEqual([]);
    } finally {
      await fixture.adapter.close();
      await observed.done;
    }
  });

  it.each(["credits-stderr-first", "credits-stdout-first"] as const)(
    "fails depleted credits with %s delivery and drops the error reply",
    async (scenario) => {
      const fixture = await setupTurn(scenario);
      const events = await executeTurn(fixture);

      const failed = events.find((event) => event.type === "run.failed");
      expect(failed).toMatchObject({
        data: {
          code: harnessUsageLimitFailureCode,
          message: expect.stringContaining("prepayment credits are depleted"),
          retryable: false,
        },
      });
      expectAssistantDeltas(events).toBe("");
      expectAssistantMessages(events).toEqual([]);
    },
  );

  it("drops a provider error split across assistant chunks", async () => {
    const events = await executeTurn(await setupTurn("credits-split"));

    expect(events.find((event) => event.type === "run.failed")).toMatchObject({
      data: { code: harnessUsageLimitFailureCode },
    });
    expectAssistantDeltas(events).toBe("");
    expectAssistantMessages(events).toEqual([]);
  });

  it("classifies HTTP 429 as a usage limit and keeps its reset detail", async () => {
    const events = await executeTurn(await setupTurn("rate-limit"));

    expect(events.find((event) => event.type === "run.failed")).toMatchObject({
      data: {
        code: harnessUsageLimitFailureCode,
        message: expect.stringContaining("2026-11-01T18:00:00Z"),
      },
    });
    expectAssistantDeltas(events).toBe("");
  });

  it("routes HTTP 401 through Antigravity authentication-required", async () => {
    const events = await executeTurn(await setupTurn("unauthorized"));

    expect(events.find((event) => event.type === "run.failed")).toMatchObject({
      data: {
        code: "harness_error",
        message: "Antigravity requires Google authentication",
      },
    });
    expectAssistantDeltas(events).toBe("");
  });

  it("redacts a key-looking string from a generic provider failure", async () => {
    const events = await executeTurn(await setupTurn("redaction"));
    const failed = events.find((event) => event.type === "run.failed");

    expect(failed).toMatchObject({
      data: { code: "harness_error", message: "API key=[REDACTED]" },
    });
    expect(JSON.stringify(events)).not.toContain("AIza012345678901234567890123456789");
    expectAssistantDeltas(events).toBe("");
  });

  it("preserves successful multi-chunk reply order", async () => {
    const events = await executeTurn(await setupTurn("success-order", 0));

    expectAssistantDeltas(events).toBe("The error is fixed.");
    expectAssistantMessages(events).toEqual(["The error is fixed."]);
    expect(events.some((event) => event.type === "run.failed")).toBe(false);
  });

  it("streams a thought-first reply without holding its assistant text", async () => {
    const fixture = await setupTurn("thought-first");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("Think first"));
    await expectTerminal(observed.events, "run.completed");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();

    const thought = observed.events.findIndex((event) => event.type === "reasoning.delta");
    const reply = observed.events.findIndex((event) => event.type === "assistant.delta");
    const terminal = observed.events.findIndex((event) => event.type === "run.completed");
    expect(thought).toBeGreaterThan(-1);
    expect(reply).toBeGreaterThan(thought);
    expect(reply).toBeLessThan(terminal);
    expectAssistantDeltas(observed.events).toBe("READY");
  });

  it("fails a thought-first turn when its correlated diagnostic block closes after the prompt", async () => {
    const events = await executeTurn(await setupTurn("thought-error-delayed-close"));

    expect(events.find((event) => event.type === "run.failed")).toMatchObject({
      data: {
        code: harnessUsageLimitFailureCode,
        message: expect.stringContaining("prepayment credits are depleted"),
      },
    });
    expectAssistantDeltas(events).toBe("Your prepayment credits are depleted.");
    expect(events.some((event) => event.type === "run.completed")).toBe(false);
  });

  it("flushes an assistant-only reply in order after it exceeds 2048 characters", async () => {
    const events = await executeTurn(await setupTurn("long-reply"));

    expectAssistantDeltas(events).toBe(`${"a".repeat(1_024)}${"b".repeat(1_025)}`);
    expectAssistantMessages(events).toEqual([`${"a".repeat(1_024)}${"b".repeat(1_025)}`]);
  });

  it("ignores a complete error block attributed to another session", async () => {
    const events = await executeTurn(await setupTurn("foreign-session", 0));

    expect(events.some((event) => event.type === "run.failed")).toBe(false);
    expectAssistantDeltas(events).toBe("FOREIGN SAFE");
    expectAssistantMessages(events).toEqual(["FOREIGN SAFE"]);
  });

  it("keeps waiting when diagnostics have not closed a block for this session", () => {
    expect(
      settleAntigravityHeldAssistant({
        assistantText: "wrong session",
        providerSessionReference: "11111111-1111-4111-8111-111111111111",
        stderrTail: [
          "received model response error: Error 500, Message: foreign failure, Status: INTERNAL, Details: []",
          "Antigravity SDK error processing prompt for session 22222222-2222-4222-8222-222222222222",
          "received model response error: Error 500, Message: current failure, Status: INTERNAL, Details: []",
        ].join("\n"),
      }),
    ).toEqual({ status: "pending" });
  });

  it("takes status and message only from the matching session block", () => {
    const foreign = [
      "received model response error: Error 402, Message: current echo, Status: RESOURCE_EXHAUSTED, Details: []",
      "System step error (HTTP 402): foreign failure",
      "Antigravity SDK error processing prompt for session 22222222-2222-4222-8222-222222222222",
    ];
    const current = [
      "received model response error: Error 500, Message: current echo, Status: INTERNAL, Details: []",
      "System step error (HTTP 500): current failure",
      "Antigravity SDK error processing prompt for session 11111111-1111-4111-8111-111111111111",
    ];

    expect(
      settleAntigravityHeldAssistant({
        assistantText: "current echo",
        providerSessionReference: "11111111-1111-4111-8111-111111111111",
        stderrTail: [...foreign, ...current].join("\n"),
      }),
    ).toMatchObject({
      discardAssistant: true,
      error: { code: "harness_error", message: "current echo" },
      status: "failed",
    });
  });

  it("uses only this session's block to classify a prompt RPC error and preserves unrecognized error text", () => {
    const foreign = [
      "received model response error: Error 429, Message: foreign quota, Status: RESOURCE_EXHAUSTED, Details: []",
      "Antigravity SDK error processing prompt for session 22222222-2222-4222-8222-222222222222",
    ].join("\n");

    expect(
      classifyAntigravityAcpError(new Error("prompt RPC failed"), {
        operation: "prompt",
        providerSessionReference: "11111111-1111-4111-8111-111111111111",
        stderrTail: foreign,
      }),
    ).toMatchObject({ code: "harness_error", message: "prompt RPC failed" });
  });

  it("does not let a block closed before the prompt fail the turn", async () => {
    const fixture = await setupTurn("late-block");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await vi.waitFor(
      () => {
        expect(
          fixture.stderr,
          "Agent did not close its old error block before the prompt",
        ).toContain("Antigravity SDK error processing prompt for session");
      },
      { timeout: 1_000 },
    );
    await session.execute(fixture.turn("Turn after old diagnostics"));
    await vi.waitFor(() => {
      expect(observed.events.filter((event) => event.type === "run.completed")).toHaveLength(1);
    });
    await session.stop();
    await observed.done;
    await fixture.adapter.close();

    expect(observed.events.some((event) => event.type === "run.failed")).toBe(false);
    expectAssistantDeltas(observed.events).toBe("SECOND");
  });
});

async function setupTurn(scenario: TurnScenario, deadlineMs = 500) {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-antigravity-error-"));
  temporaryDirectories.push(directory);
  const workspacePath = join(directory, "workspace");
  await mkdir(workspacePath);
  const instanceId = createId("harnessInstance") as HarnessInstanceId;
  const environment = { GEMINI_API_KEY: "fixture-owned-secret", PATH: process.env.PATH ?? "" };
  const fixture = fileURLToPath(
    new URL("./test-fixtures/fake-antigravity-acp.mjs", import.meta.url),
  );
  let stderr = "";
  const adapter = new AcpHarnessAdapter(
    instanceId,
    {
      capabilities: {
        approvals: true,
        attachments: true,
        interruption: true,
        mcpImageContent: true,
        resume: true,
        steering: false,
        toolCalls: true,
        userInput: true,
      },
      engineLabel: "Antigravity",
      hooks: {
        classifyError: classifyAntigravityAcpError,
        extractElicitationForm: extractAntigravityElicitationForm,
        extractPermissionQuestion: extractAntigravityPermissionQuestion,
        holdAssistant: {
          deadlineMs,
          maxCharacters: 2_048,
          settle: settleAntigravityHeldAssistant,
        },
        normalizeUpdate: normalizeAntigravityUpdate,
        permissionChoices: () => [],
        permissionDisposition: antigravityPermissionDisposition,
        toolHoldsCompletion: antigravityToolHoldsCompletion,
        toolIdentity: antigravityToolIdentity,
      },
      launch: () => ({
        args: [fixture, scenario],
        cwd: dirname(fixture),
        environment,
        executable: process.execPath,
      }),
      policy: {
        accessModeIds: {
          "approval-required": "default",
          "auto-accept-edits": "auto_edit",
          auto: "default",
          "full-access": "yolo",
        },
        cancel: { behavior: "wait-for-prompt" },
        clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
        clientInfo: { name: "zed", version: "0.0.0" },
        eagerAuthentication: false,
        initializeDeadlineMs: 1_000,
        model: { type: "set-model" },
        protocolVersion: 1,
        resume: { method: "resume", suppressReplay: false },
      },
    },
    {
      spawn: (launch) => {
        const process = spawnSupervised(launch);
        process.child.stderr.on("data", (chunk: Buffer | string) => {
          stderr += chunk.toString();
        });
        return process;
      },
    },
  );
  const context: HarnessSessionContext = {
    accessMode: "full-access",
    agentTools: {
      tools: ["opensteer_task_read", "plugin_call", "computer_use"],
      toolsRevision: "test-tools-v1",
      instructions: "Host Opensteer instructions",
      skills: ["opensteer:plugins"],
      token: "agent-token",
      url: "https://host/mcp",
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    personalContext: true,
    personLineage: true,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "gemini-test",
      options: {},
      providerId: "google",
    }),
    platformGuide: "Opensteer guide.",
    providerState: {
      continuationKey: "test-store",
      kind: "isolated",
      privateStateRoot: directory,
      providerHomeDirectory: join(directory, "profile"),
      store: { directory, id: "test-store" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(directory, "thread-state"),
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
  };
  return {
    adapter,
    context,
    get stderr() {
      return stderr;
    },
    turn(text: string): HarnessRunInput {
      return {
        context: {
          assignment: null,
          threadState: { previousAssignment: null, previousRun: null },
          startedAt: "2026-08-22T00:00:00.000Z",
        },
        environment,
        inputs: [
          {
            author: {
              displayName: "Person",
              kind: "human",
              principalId: "person:test",
              userId: createId("user"),
            },
            content: [{ text, type: "text" }],
            createdAt: new Date().toISOString(),
            kind: "input",
            messageId: createId("message"),
          },
        ],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      };
    },
  };
}

async function executeTurn(fixture: Awaited<ReturnType<typeof setupTurn>>) {
  const session = await fixture.adapter.startSession(fixture.context);
  const observed = observe(session.events);
  await session.execute(fixture.turn("Trigger provider failure"));
  await expectTerminal(observed.events);
  await session.stop();
  await observed.done;
  await fixture.adapter.close();
  return observed.events;
}

function observe(events: AsyncIterable<HarnessEvent>) {
  const collected: HarnessEvent[] = [];
  const done = (async () => {
    for await (const event of events) collected.push(event);
  })();
  return { done, events: collected };
}

function expectAssistantDeltas(events: readonly HarnessEvent[]) {
  return expect(
    events.flatMap((event) => (event.type === "assistant.delta" ? [event.data.text] : [])).join(""),
  );
}

function expectAssistantMessages(events: readonly HarnessEvent[]) {
  return expect(
    events.flatMap((event) =>
      event.type === "assistant.message"
        ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        : [],
    ),
  );
}

async function expectTerminal(
  events: readonly HarnessEvent[],
  expected?: "run.completed" | "run.failed",
): Promise<void> {
  await vi.waitFor(() => {
    expect(
      events.some((event) =>
        expected ? event.type === expected : ["run.completed", "run.failed"].includes(event.type),
      ),
    ).toBe(true);
  });
}

it("delivers two namespaced review skills and a loose review through Antigravity ACP", async () => {
  const fixture = await setupTurn("skills");
  const skills = await collisionSkills(fixture.context.workspacePath);
  const session = await fixture.adapter.startSession({ ...fixture.context, skills });
  const observer = observe(session.events);
  await session.execute(fixture.turn("Use the review skills."));
  await session.stop();
  await observer.done;
  const payload = JSON.stringify(
    observer.events.filter((event) => event.type === "assistant.message"),
  );
  for (const skill of skills.skills) {
    expect(payload).toContain(`${skill.fullName} workflow`);
    expect(payload).toContain(skill.path);
  }
  await fixture.adapter.close();
});

it("starts every session on the person's own HOME", async () => {
  const fixture = await setupTurn("skills");
  const prepared = vi.spyOn(antigravityRuntime, "prepareAntigravityRuntime").mockResolvedValue({
    directory: fixture.context.workspacePath,
    executable: process.execPath,
    protocolVersion: 1,
    version: "1.5.16",
  });
  const driver = new AntigravityHarnessDriver({
    nodeExecutable: process.execPath,
    runtimeCacheDirectory: fixture.context.workspacePath,
  });
  try {
    await driver.prepare({
      config: {},
      environment: fixture.context.environment,
      providerState: fixture.context.providerState,
      signal: AbortSignal.timeout(2_000),
      sourceId: "google",
      workingDirectory: fixture.context.workspacePath,
    });
    const adapter = await driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "google",
    });
    try {
      const launches: HarnessProcessLaunch[] = [];
      await adapter
        .startSession({
          ...fixture.context,
          environment: { ...fixture.context.environment, HOME: "/Users/person" },
          personalContext: false,
          personLineage: false,
          wrapProcessLaunch: (launch) => {
            launches.push(launch);
            throw new Error("Stop before spawning Antigravity");
          },
        })
        .catch(() => undefined);
      expect(launches).toHaveLength(1);
      expect(launches[0]?.environment.HOME).toBe("/Users/person");
      expect(launches[0]?.environment.GEMINI_HOME).toBe(
        fixture.context.providerState.providerHomeDirectory,
      );
    } finally {
      await adapter.close();
    }
  } finally {
    prepared.mockRestore();
    await fixture.adapter.close();
  }
});

describe("Antigravity ACP native questions end-to-end", () => {
  it("never auto-approves interaction_* permission questions in full-access mode", () => {
    expect(
      antigravityPermissionDisposition(
        {
          options: [
            { id: "continue", kind: "allow_once", label: "Continue with draft" },
            { id: "pause", kind: "reject_once", label: "Pause and review" },
          ],
          toolCall: { id: "interaction_42", title: "Ready to publish?" },
        },
        { accessMode: "full-access", workspacePath: "/tmp/ws", writableRoots: ["/tmp/ws"] },
      ),
    ).toBe("ask");
  });

  it("folds 2-question ask_question elicitation into 2 optional fields and maps custom text to qN_other", async () => {
    const fixture = await setupTurn("ask-question-video-launch");
    const session = await fixture.adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      const running = session.execute(fixture.turn("Help with video launch"));
      await vi.waitFor(() =>
        expect(observer.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const opened = observer.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      expect(opened.data.request.kind).toBe("harness.input");
      expect(opened.data.request.presentation).toEqual({
        fields: [
          {
            choices: [
              { label: "Use the uploaded file as-is", value: "Use the uploaded file as-is" },
              { label: "Re-encode at 1080p", value: "Re-encode at 1080p" },
            ],
            custom: true,
            id: "q1",
            multiSelect: false,
            prompt: "How should we handle the video asset?",
            required: false,
            secret: false,
          },
          {
            choices: [
              { label: "Post immediately", value: "Post immediately" },
              { label: "Schedule for 9am PT", value: "Schedule for 9am PT" },
            ],
            custom: true,
            id: "q2",
            multiSelect: false,
            prompt: "When should the launch post go live?",
            required: false,
            secret: false,
          },
        ],
        kind: "form",
        title: "More information needed",
      });

      await session.resolveRequest(opened.data.request.id, {
        answers: {
          q1: ["Use the uploaded file as-is"],
          q2: ["Wait until Friday noon"],
        },
        kind: "form",
      });
      await running;
      const responseText = observer.events
        .flatMap((event) =>
          event.type === "assistant.message"
            ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        )
        .join("");
      expect(JSON.parse(responseText)).toEqual({
        action: "accept",
        content: {
          q1: "Use the uploaded file as-is",
          q2_other: "Wait until Friday noon",
        },
      });
    } finally {
      await session.stop();
      await observer.done;
      await fixture.adapter.close();
    }
  });

  it("omits skipped optional ask_question fields cleanly on the ACP wire", async () => {
    const fixture = await setupTurn("ask-question-video-launch");
    const session = await fixture.adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      const running = session.execute(fixture.turn("Help with video launch"));
      await vi.waitFor(() =>
        expect(observer.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const opened = observer.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      await session.resolveRequest(opened.data.request.id, {
        answers: { q1: ["Re-encode at 1080p"] },
        kind: "form",
      });
      await running;
      const responseText = observer.events
        .flatMap((event) =>
          event.type === "assistant.message"
            ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        )
        .join("");
      expect(JSON.parse(responseText)).toEqual({
        action: "accept",
        content: { q1: "Re-encode at 1080p" },
      });
    } finally {
      await session.stop();
      await observer.done;
      await fixture.adapter.close();
    }
  });

  it("routes interaction_* permission questions to harness.input even in full-access mode", async () => {
    const fixture = await setupTurn("ask-question-permission");
    const session = await fixture.adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      const running = session.execute(fixture.turn("Publish"));
      await vi.waitFor(() =>
        expect(observer.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const opened = observer.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      expect(opened.data.request.kind).toBe("harness.input");
      expect(opened.data.request.presentation).toEqual({
        fields: [
          {
            choices: [
              { label: "Continue with draft", value: "continue" },
              { label: "Pause and review", value: "pause" },
            ],
            custom: false,
            id: "interaction_42",
            multiSelect: false,
            prompt: "Ready to publish?",
            secret: false,
          },
        ],
        kind: "form",
        title: "More information needed",
      });
      await session.resolveRequest(opened.data.request.id, {
        answers: { interaction_42: ["pause"] },
        kind: "form",
      });
      await running;
      const responseText = observer.events
        .flatMap((event) =>
          event.type === "assistant.message"
            ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        )
        .join("");
      expect(JSON.parse(responseText)).toEqual({
        outcome: { optionId: "pause", outcome: "selected" },
      });
    } finally {
      await session.stop();
      await observer.done;
      await fixture.adapter.close();
    }
  });

  it("normalizes Antigravity usage_update as reply-ended while preserving unknown updates as ignore", () => {
    expect(
      normalizeAntigravityUpdate({ sessionUpdate: "usage_update", used: 9_000, size: 1_048_576 }),
    ).toEqual([{ kind: "reply-ended" }]);
    expect(
      normalizeAntigravityUpdate({
        sessionUpdate: "usage_update",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    ).toEqual([{ kind: "usage", inputTokens: 10, outputTokens: 5 }, { kind: "reply-ended" }]);
    expect(normalizeAntigravityUpdate({ sessionUpdate: "unknown_custom_update" })).toEqual([
      { kind: "ignore" },
    ]);
  });

  it("flushes status replies and enters background phase while waiting on schedule and background commands", async () => {
    const fixture = await setupTurn("background-schedule-wake");
    const session = await fixture.adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      const running = session.execute(fixture.turn("Run media wave"));
      await vi.waitFor(() =>
        expect(
          observer.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      const beforeWake = [...observer.events];
      const firstMessageIndex = beforeWake.findIndex(
        (event) =>
          event.type === "assistant.message" &&
          event.data.content.some(
            (part) => part.type === "text" && part.text.includes("Media wave is running"),
          ),
      );
      const bgIndex = beforeWake.findIndex(
        (event) => event.type === "run.phase" && event.data.phase === "background",
      );
      expect(firstMessageIndex).toBeGreaterThanOrEqual(0);
      expect(bgIndex).toBeGreaterThan(firstMessageIndex);
      expect(beforeWake[bgIndex]).toMatchObject({
        data: { holdsCompletion: true, phase: "background" },
        type: "run.phase",
      });

      await running;
      const turnIndex = observer.events.findIndex(
        (event, idx) => idx > bgIndex && event.type === "run.phase" && event.data.phase === "turn",
      );
      const wakeDeltaIndex = observer.events.findIndex(
        (event, idx) =>
          idx > bgIndex &&
          event.type === "assistant.delta" &&
          event.data.text.includes("Media wave finished"),
      );
      expect(turnIndex).toBeGreaterThan(bgIndex);
      expect(wakeDeltaIndex).toBeGreaterThan(turnIndex);
      expect(
        observer.events
          .filter((event) => event.type === "assistant.message")
          .map((event) =>
            event.data.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          ),
      ).toEqual([
        "Media wave is running; watching on a 15m timer.",
        "Media wave finished cleanly.",
      ]);
      expect(observer.events.some((event) => event.type === "run.completed")).toBe(true);
    } finally {
      await session.stop();
      await observer.done;
      await fixture.adapter.close();
    }
  });
});
