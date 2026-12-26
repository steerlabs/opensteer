import { agentTools } from "@opensteer/agent-tools";
import {
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
  OpensteerError,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessInput,
  type HarnessLog,
  type HarnessRunInput,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { parseCaptureJsonl } from "@opensteer/shared/test-support/captureJsonl";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeCodexUsageLimit,
  classifyCodexResumeError,
  codexAccessModeConfiguration,
  codexErrorCode,
  CodexHarnessDriver,
  codexMessageResetAt,
  codexUsageLimitResetAt,
  isBrokenCodexResumeRpcError,
  isCodexActiveWriterError,
  isCodexResumeArchivedError,
  isCodexResumeClosingError,
  isCodexUsageLimitError,
} from "./codex-driver.js";
import { codexThreadRuntimeDefaults } from "./features.js";

const fakeServer = fileURLToPath(
  new URL("./test-fixtures/fake-codex-app-server.mjs", import.meta.url),
);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

interface ParityFixture {
  readonly adapter: HarnessAdapter;
  readonly capture: () => Promise<readonly Record<string, unknown>[]>;
  readonly context: HarnessSessionContext;
  readonly directory: string;
  readonly logs: Array<{
    readonly level: string;
    readonly event: string;
    readonly data?: Readonly<Record<string, unknown>> | undefined;
  }>;
  readonly makeContext: (overrides?: Partial<HarnessSessionContext>) => HarnessSessionContext;
  readonly turn: (text: string, overrides?: Partial<HarnessRunInput>) => HarnessRunInput;
}

async function setupParity(
  scenario: string,
  options: {
    readonly accessMode?: HarnessSessionContext["accessMode"];
    readonly commandEnvironment?: Record<string, string>;
    readonly environmentOverrides?: Record<string, string>;
    readonly protocolLogDirectory?: string;
    readonly retryBudgetMs?: number;
    readonly serverArguments?: readonly string[];
    readonly sharedEngine?: boolean;
    readonly threadCloseMaxMs?: number;
  } = {},
): Promise<ParityFixture> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-parity-"));
  temporaryDirectories.push(directory);
  const defaultCodexHome = join(directory, "ambient-codex-home");
  await mkdir(defaultCodexHome, { recursive: true });
  await writeFile(
    join(defaultCodexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-test-stub", auth_mode: "apikey" }),
  );
  const capturePath = join(directory, "capture.jsonl");
  const environment = stringEnvironment({
    ...process.env,
    CODEX_HOME: defaultCodexHome,
    ...options.environmentOverrides,
    FAKE_CODEX_CAPTURE_PATH: capturePath,
    FAKE_CODEX_SCENARIO: scenario,
  });
  const logs: ParityFixture["logs"] = [];
  const log: HarnessLog = (level, event, data) => {
    logs.push({ data, event, level });
  };
  const driver = new CodexHarnessDriver({
    launch: {
      arguments: [fakeServer, ...(options.serverArguments ?? [])],
      executable: process.execPath,
    },
    ...(options.retryBudgetMs !== undefined ? { retryBudgetMs: options.retryBudgetMs } : {}),
    ...(options.threadCloseMaxMs !== undefined
      ? { threadCloseMaxMs: options.threadCloseMaxMs }
      : {}),
  });
  const harnessInstanceId = createId("harnessInstance") as HarnessInstanceId;
  const adapter = await driver.create({
    config: {},
    instanceId: harnessInstanceId,
    log,
    sourceId: "openai",
  });
  const skillPath = join(directory, "skills", "projects");
  await mkdir(skillPath, { recursive: true });
  await writeFile(
    join(skillPath, "SKILL.md"),
    "---\nname: projects\ndescription: Test.\n---\n\nTest skill.\n",
  );
  const makeContext = (overrides: Partial<HarnessSessionContext> = {}): HarnessSessionContext => {
    const commandEnvironment = overrides.commandEnvironment ?? options.commandEnvironment ?? {};
    const baseEnvironment = overrides.environment ?? { ...environment, ...commandEnvironment };
    const threadId = overrides.threadId ?? createId("thread");
    return {
      accessMode: overrides.accessMode ?? options.accessMode ?? "full-access",
      agentTools: {
        instructions: "Host Opensteer instructions",
        skills: ["opensteer:plugins"],
        token: "test-agent-tools-secret-token",
        tools: agentTools.filter((tool) => tool.callers.includes("run")).map(({ name }) => name),
        toolsRevision: "test-tools-v1",
        url: "https://host.example/internal/v1/mcp",
      },
      commandEnvironment,
      environment: baseEnvironment,
      environmentId: createId("environment"),
      harnessInstanceId,
      history: [],
      historyWindow: { byteCount: 2, hasEarlier: false, itemCount: 0 },
      instructions: "Follow the workspace instructions.",
      machineAccessNotice: "No other computers are reachable from this Run.",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: { effort: "low" },
        providerId: "openai",
      }),
      personalContext: false,
      personLineage: false,
      platformGuide: "Opensteer platform guide.",
      ...(options.protocolLogDirectory
        ? { protocolLogDirectory: options.protocolLogDirectory }
        : {}),
      providerState: {
        continuationKey: "codex-parity-continuation",
        kind: "ambient",
        privateStateRoot: join(directory, "private-state"),
        providerHomeDirectory: join(directory, "ambient-codex-home"),
        store: { directory: join(directory, "provider-store"), id: "codex-parity-store" },
      },
      signal: new AbortController().signal,
      skills: {
        skills: [
          {
            fullName: "projects",
            localName: "projects",
            path: skillPath,
            plugin: null,
          },
        ],
      },
      threadId,
      threadStateDirectory: join(directory, "state", "threads", threadId),
      workspacePath: directory,
      writableRoots: [directory],
      wrapProcessLaunch: (launch) => launch,
      ...(options.sharedEngine === false
        ? {}
        : {
            sharedEngine: {
              environment,
              workingDirectory: join(directory, "engine"),
              wrapProcessLaunch: (launch) => launch,
            },
          }),
      ...overrides,
    };
  };
  const context = makeContext();
  return {
    adapter,
    capture: async () => {
      const text = await readFile(capturePath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      return parseCaptureJsonl(text) as Record<string, unknown>[];
    },
    context,
    directory,
    logs,
    makeContext,
    turn: (text, overrides = {}) => ({
      context: {
        assignment: null,
        startedAt: "2026-08-22T00:00:00.000Z",
        threadState: { previousAssignment: null, previousRun: null },
      },
      environment: overrides.environment ?? context.environment,
      inputs: [humanInput(text)],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
      ...overrides,
    }),
  };
}

function observe(stream: AsyncIterable<HarnessEvent>) {
  const events: HarnessEvent[] = [];
  const waiters: Array<{
    readonly predicate: (event: HarnessEvent) => boolean;
    readonly resolve: (event: HarnessEvent) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  let finished = false;
  let streamError: unknown;
  const done = (async () => {
    try {
      for await (const event of stream) {
        events.push(event);
        for (let index = waiters.length - 1; index >= 0; index -= 1) {
          const waiter = waiters[index]!;
          if (waiter.predicate(event)) {
            waiters.splice(index, 1);
            waiter.resolve(event);
          }
        }
      }
    } catch (error) {
      streamError = error;
    } finally {
      finished = true;
      for (const waiter of waiters.splice(0)) {
        waiter.reject(streamError ?? new Error("Event stream ended before expected event"));
      }
    }
  })();
  return {
    done,
    events,
    get error() {
      return streamError;
    },
    waitFor<T extends HarnessEvent["type"]>(
      type: T,
      predicate?: (event: Extract<HarnessEvent, { type: T }>) => boolean,
    ): Promise<Extract<HarnessEvent, { type: T }>> {
      const match = (event: HarnessEvent): event is Extract<HarnessEvent, { type: T }> =>
        event.type === type &&
        (!predicate || predicate(event as Extract<HarnessEvent, { type: T }>));
      const existing = events.find(match);
      if (existing) return Promise.resolve(existing);
      if (finished) {
        return Promise.reject(streamError ?? new Error(`Stream ended without ${type}`));
      }
      return new Promise((resolve, reject) => {
        waiters.push({
          predicate: match,
          reject,
          resolve: (event) => resolve(event as Extract<HarnessEvent, { type: T }>),
        });
      });
    },
  };
}

function humanInput(text: string): HarnessInput {
  return {
    author: {
      displayName: "Test user",
      kind: "human",
      principalId: "test-principal",
    },
    content: [{ text, type: "text" }],
    createdAt: "2026-08-22T00:00:00.000Z",
    kind: "input",
    messageId: createId("message"),
  };
}

function stringEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

describe("Codex resume error classification (T3 parity)", () => {
  const resumeError = (message: string, rpcCode = -32600) =>
    new OpensteerError({
      code: "harness_error",
      details: { method: "thread/resume", rpcCode },
      message: `Codex app-server thread/resume failed: ${message}`,
    });

  it("distinguishes archived, closing, active-writer, broken rollout, and generic RPC errors", () => {
    const archived = resumeError("session thr-1 is archived");
    expect(isCodexResumeArchivedError(archived)).toBe(true);
    expect(isBrokenCodexResumeRpcError(archived)).toBe(false);

    const closing = resumeError("thread thr-1 is closing");
    expect(isCodexResumeClosingError(closing)).toBe(true);
    expect(isBrokenCodexResumeRpcError(closing)).toBe(false);

    const activeWriter = resumeError("thread thr-1 already has an active writer");
    expect(isCodexActiveWriterError(activeWriter)).toBe(true);
    expect(isBrokenCodexResumeRpcError(activeWriter)).toBe(false);
    expect(classifyCodexResumeError(activeWriter)).toMatchObject({
      code: "conflict",
      retryable: true,
    });

    for (const message of [
      "no rollout found for thread id thr-1",
      "corrupt rollout file for thread thr-1",
      "thread not found: thr-1",
      "session thr-1 does not exist",
    ]) {
      const broken = resumeError(message);
      expect(isBrokenCodexResumeRpcError(broken)).toBe(true);
      expect(classifyCodexResumeError(broken)).toMatchObject({
        code: harnessSessionBrokenFailureCode,
        retryable: true,
      });
    }

    const generic = resumeError("internal transient sqlite busy", -32603);
    expect(isBrokenCodexResumeRpcError(generic)).toBe(false);
    expect(classifyCodexResumeError(generic)).toBe(generic);
  });
});

describe("Codex resumeNativeThread state machine (T3 parity)", () => {
  it("auto-unarchives an archived thread and retries thread/resume cleanly", async () => {
    const fixture = await setupParity("resume-archived");
    try {
      const session = await fixture.adapter.resumeSession("codex-thread-1", fixture.context);
      const observer = observe(session.events);
      await session.execute(fixture.turn("Continue archived conversation"));
      await observer.waitFor("run.completed");
      await session.stop();
      const captured = await fixture.capture();
      const methods = captured.map((entry) => entry.method).filter(Boolean);
      expect(methods).toContain("thread/unarchive");
      expect(methods.filter((method) => method === "thread/resume")).toHaveLength(2);
      expect(methods.indexOf("thread/unarchive")).toBeGreaterThan(methods.indexOf("thread/resume"));
    } finally {
      await fixture.adapter.close();
    }
  });

  it("maps rollout-missing failure during thread/unarchive to harness_session_broken", async () => {
    const fixture = await setupParity("resume-unarchive-missing");
    try {
      await expect(
        fixture.adapter.resumeSession("codex-thread-1", fixture.context),
      ).rejects.toMatchObject({
        code: harnessSessionBrokenFailureCode,
        retryable: true,
      });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("awaits thread/closed and retries thread/resume when Codex reports is closing", async () => {
    const fixture = await setupParity("resume-closing");
    try {
      const session = await fixture.adapter.resumeSession("codex-thread-1", fixture.context);
      const observer = observe(session.events);
      await session.execute(fixture.turn("Resume after close"));
      await observer.waitFor("run.completed");
      await session.stop();
      const captured = await fixture.capture();
      expect(captured.filter((entry) => entry.method === "thread/resume")).toHaveLength(2);
      expect(fixture.logs.some((entry) => entry.event === "codex.resume.wait-closing")).toBe(true);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("never misclassifies stuck is-closing resume as harness_session_broken", async () => {
    const fixture = await setupParity("resume-closing-stuck", { threadCloseMaxMs: 60 });
    try {
      await expect(
        fixture.adapter.resumeSession("codex-thread-1", fixture.context),
      ).rejects.toMatchObject({
        code: "harness_error",
      });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("classifies already-has-an-active-writer as retryable conflict (never broken)", async () => {
    const fixture = await setupParity("resume-active-writer");
    try {
      await expect(
        fixture.adapter.resumeSession("codex-thread-1", fixture.context),
      ).rejects.toMatchObject({
        code: "conflict",
        retryable: true,
      });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("preserves generic thread/resume RPC errors as harness_error instead of broken", async () => {
    const fixture = await setupParity("resume-generic-error");
    try {
      await expect(
        fixture.adapter.resumeSession("codex-thread-1", fixture.context),
      ).rejects.toMatchObject({
        code: "harness_error",
      });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("never exposes a session reference when startup fails during MCP verification", async () => {
    const fixture = await setupParity("opensteer-not-allowed");
    try {
      await expect(fixture.adapter.startSession(fixture.context)).rejects.toMatchObject({
        code: "harness_error",
      });
    } finally {
      await fixture.adapter.close();
    }
  });
});

describe("Codex shared app-server resilience & per-thread routing (T3 parity)", () => {
  it("passes mcp_optional_startup_grace_ms=10000 and suppress_unstable_features_warning on launch and thread config", async () => {
    const fixture = await setupParity("reasoning");
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      await session.stop();
      const captured = await fixture.capture();
      const proc = captured.find((entry) => entry.fakeCodexProcess)?.fakeCodexProcess as {
        argv?: string[];
      };
      expect(proc?.argv).toContain("mcp_optional_startup_grace_ms=10000");
      expect(proc?.argv).toContain("suppress_unstable_features_warning=true");
      const threadStart = captured.find((entry) => entry.method === "thread/start") as {
        params?: { config?: Record<string, unknown> };
      };
      expect(threadStart?.params?.config).toMatchObject(codexThreadRuntimeDefaults);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("runs generateText without global feature enumeration or failing on unknown default-on features", async () => {
    const fixture = await setupParity("reasoning");
    try {
      const result = await fixture.adapter.generateText!({
        context: {
          ...fixture.context,
          scratchDirectory: join(fixture.directory, "scratch"),
        },
        modelSelection: fixture.context.modelSelection,
        prompt: "Name this task in two lines.",
        signal: new AbortController().signal,
      });
      expect(result.ok).toBe(true);
      const captured = await fixture.capture();
      expect(captured.some((entry) => entry.method === "experimentalFeature/list")).toBe(false);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("keeps a shared app-server and sibling session alive through stray stdout and unknown response IDs", async () => {
    const fixture = await setupParity("stray-stdout-and-unknown-id", {
      serverArguments: ["--unique-threads"],
    });
    try {
      const first = await fixture.adapter.startSession(fixture.makeContext());
      const second = await fixture.adapter.startSession(fixture.makeContext());
      const firstObserver = observe(first.events);
      const secondObserver = observe(second.events);

      await Promise.all([
        first.execute(fixture.turn("First turn")),
        second.execute(fixture.turn("Second turn")),
      ]);
      await Promise.all([
        firstObserver.waitFor("run.completed"),
        secondObserver.waitFor("run.completed"),
      ]);
      expect(
        firstObserver.events
          .filter((event) => event.type === "assistant.message")
          .map((event) => event.data.content),
      ).toEqual([[{ text: "Survived stray frames.", type: "text" }]]);
      expect(
        secondObserver.events
          .filter((event) => event.type === "assistant.message")
          .map((event) => event.data.content),
      ).toEqual([[{ text: "Survived stray frames.", type: "text" }]]);

      await first.stop();
      await second.stop();

      const captured = await fixture.capture();
      const pids = new Set(
        captured
          .filter((entry) => entry.fakeCodexProcess)
          .map((entry) => (entry.fakeCodexProcess as { pid: number }).pid),
      );
      expect(pids.size).toBe(1);
      expect(fixture.logs.some((entry) => entry.event === "codex.process.stray-stdout")).toBe(true);
      expect(
        fixture.logs.some((entry) => entry.event === "codex.process.unknown-response-id"),
      ).toBe(true);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("treats notSubscribed on thread/unsubscribe cleanly without retiring the shared app-server", async () => {
    const fixture = await setupParity("reasoning", {
      serverArguments: ["--unique-threads", "--unsubscribe-not-subscribed"],
      threadCloseMaxMs: 250,
    });
    try {
      const first = await fixture.adapter.startSession(fixture.makeContext());
      const second = await fixture.adapter.startSession(fixture.makeContext());
      const secondObserver = observe(second.events);

      await first.stop();
      // Sibling session on the SAME shared app-server must survive and complete.
      await second.execute(fixture.turn("Still alive after sibling notSubscribed"));
      await secondObserver.waitFor("run.completed");
      await second.stop();

      const captured = await fixture.capture();
      const pids = new Set(
        captured
          .filter((entry) => entry.fakeCodexProcess)
          .map((entry) => (entry.fakeCodexProcess as { pid: number }).pid),
      );
      expect(pids.size).toBe(1);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("tolerates -32600 Already initialized on app-server startup", async () => {
    const fixture = await setupParity("already-initialized");
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      const observer = observe(session.events);
      await session.execute(fixture.turn("Run after Already initialized"));
      await observer.waitFor("run.completed");
      await session.stop();
      expect(
        fixture.logs.some((entry) => entry.event === "codex.app-server.already-initialized"),
      ).toBe(true);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("isolates unclaimed thread discovery holding to that thread without pausing sibling sessions", async () => {
    const fixture = await setupParity("unclaimed-discovery-isolation", {
      serverArguments: ["--unique-threads", "--thread-read-delay-ms=60000"],
    });
    try {
      const triggerSession = await fixture.adapter.startSession(fixture.makeContext());
      const siblingSession = await fixture.adapter.startSession(fixture.makeContext());
      const triggerObserver = observe(triggerSession.events);
      const siblingObserver = observe(siblingSession.events);

      // Session A triggers an unclaimed orphan thread whose thread/read takes 60 seconds.
      await triggerSession.execute(fixture.turn("trigger-unclaimed"));
      await triggerObserver.waitFor("run.completed");

      // While that 60s discovery is STILL in flight, Session B receives streaming
      // deltas and completes immediately on the SAME shared app-server.
      const startedAt = Date.now();
      const siblingRun = siblingSession.execute(fixture.turn("sibling-fast"));
      const delta = await siblingObserver.waitFor("assistant.delta");
      const elapsedToDeltaMs = Date.now() - startedAt;
      expect(delta.data.text).toBe("Sibling delivered immediately.");
      expect(elapsedToDeltaMs).toBeLessThan(1_000);
      await siblingRun;
      await siblingObserver.waitFor("run.completed");

      await triggerSession.stop();
      await siblingSession.stop();

      const captured = await fixture.capture();
      const pids = new Set(
        captured
          .filter((entry) => entry.fakeCodexProcess)
          .map((entry) => (entry.fakeCodexProcess as { pid: number }).pid),
      );
      expect(pids.size).toBe(1);
    } finally {
      await fixture.adapter.close();
    }
  });
});

describe("Codex granular approvalPolicy & MCP elicitations (T3 parity)", () => {
  it("keeps mcp_elicitations enabled in full-access granular policy", () => {
    expect(codexAccessModeConfiguration("full-access", ["/workspace"]).approvalPolicy).toEqual({
      granular: {
        mcp_elicitations: true,
        request_permissions: false,
        rules: false,
        sandbox_approval: false,
        skill_approval: false,
      },
    });
  });

  it("surfaces form mcpServer/elicitation/request as harness.input and coerces typed JSON fields", async () => {
    const fixture = await setupParity("mcp-elicitation-form", { accessMode: "full-access" });
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      const observer = observe(session.events);
      const execution = session.execute(fixture.turn("Run MCP elicitation form"));
      const opened = await observer.waitFor("request.opened");
      expect(opened.data.request.kind).toBe("harness.input");
      if (opened.data.request.presentation.kind !== "form") {
        throw new Error("Expected form elicitation request");
      }
      expect(opened.data.request.presentation.fields.map((field) => field.id)).toEqual([
        "dryRun",
        "environment",
        "retries",
        "tag",
        "weight",
      ]);
      expect(
        opened.data.request.presentation.fields
          .filter((field) => field.required === false)
          .map((field) => field.id),
      ).toEqual(["dryRun", "retries", "weight"]);
      await session.resolveRequest(opened.data.request.id, {
        answers: {
          dryRun: ["true"],
          environment: ["production"],
          retries: ["3"],
          tag: ["v1.2.3"],
        },
        kind: "form",
      });
      await execution;
      await observer.waitFor("run.completed");
      await session.stop();

      const captured = await fixture.capture();
      const response = captured.find((entry) => entry.mcpElicitationResponse)
        ?.mcpElicitationResponse as { result?: unknown };
      expect(response?.result).toEqual({
        _meta: null,
        action: "accept",
        content: {
          dryRun: true,
          environment: "production",
          retries: 3,
          tag: "v1.2.3",
        },
      });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("auto-accepts empty-schema MCP tool approval elicitations in full-access and prompts in approval-required", async () => {
    const fullAccess = await setupParity("mcp-elicitation-tool-approval", {
      accessMode: "full-access",
    });
    try {
      const session = await fullAccess.adapter.startSession(fullAccess.context);
      const observer = observe(session.events);
      await session.execute(fullAccess.turn("Approve MCP tool automatically"));
      await observer.waitFor("run.completed");
      expect(observer.events.some((event) => event.type === "request.opened")).toBe(false);
      await session.stop();
      const captured = await fullAccess.capture();
      expect(
        captured.find((entry) => entry.mcpElicitationResponse)?.mcpElicitationResponse,
      ).toMatchObject({
        result: { _meta: null, action: "accept", content: {} },
      });
    } finally {
      await fullAccess.adapter.close();
    }

    const gated = await setupParity("mcp-elicitation-tool-approval", {
      accessMode: "approval-required",
    });
    try {
      const session = await gated.adapter.startSession(gated.context);
      const observer = observe(session.events);
      const execution = session.execute(gated.turn("Prompt MCP tool approval"));
      const opened = await observer.waitFor("request.opened");
      expect(opened.data.request.kind).toBe("harness.approval");
      await session.resolveRequest(opened.data.request.id, {
        kind: "choice",
        optionId: "reject",
      });
      await execution;
      await observer.waitFor("run.completed");
      await session.stop();
      const captured = await gated.capture();
      expect(
        captured.find((entry) => entry.mcpElicitationResponse)?.mcpElicitationResponse,
      ).toMatchObject({
        result: { _meta: null, action: "decline", content: null },
      });
    } finally {
      await gated.adapter.close();
    }
  });

  it("surfaces url-mode mcpServer/elicitation/request as harness.approval", async () => {
    const fixture = await setupParity("mcp-elicitation-url");
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      const observer = observe(session.events);
      const execution = session.execute(fixture.turn("Authorize Linear"));
      const opened = await observer.waitFor("request.opened");
      expect(opened.data.request.kind).toBe("harness.approval");
      if (opened.data.request.presentation.kind === "choice") {
        expect(opened.data.request.presentation.detail).toContain(
          "https://linear.app/oauth/authorize",
        );
      }
      await session.resolveRequest(opened.data.request.id, {
        kind: "choice",
        optionId: "allow-once",
      });
      await execution;
      await observer.waitFor("run.completed");
      await session.stop();
      const captured = await fixture.capture();
      expect(
        captured.find((entry) => entry.mcpElicitationResponse)?.mcpElicitationResponse,
      ).toMatchObject({
        result: { _meta: null, action: "accept", content: null },
      });
    } finally {
      await fixture.adapter.close();
    }
  });

  it("cancels pending mcpServer/elicitation/request cleanly on Stop", async () => {
    const fixture = await setupParity("mcp-elicitation-pending-interrupt");
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      const observer = observe(session.events);
      const execution = session.execute(fixture.turn("Interrupt pending elicitation"));
      await observer.waitFor("request.opened");
      await session.stop();
      await execution;
      const captured = await fixture.capture();
      expect(
        captured.find((entry) => entry.mcpElicitationResponse)?.mcpElicitationResponse,
      ).toMatchObject({
        result: { _meta: null, action: "cancel", content: null },
      });
    } finally {
      await fixture.adapter.close();
    }
  });
});

describe("Codex warm config/env drift auto-reload & background terminals (T3 parity)", () => {
  it("detects external config/read drift between turns and cleanly unloads + resumes", async () => {
    const driftDir = await mkdtemp(join(tmpdir(), "opensteer-codex-drift-"));
    temporaryDirectories.push(driftDir);
    const driftFile = join(driftDir, "drift.json");
    await writeFile(driftFile, JSON.stringify({ developer_instructions: "v1" }));

    const fixture = await setupParity("reasoning", {
      serverArguments: [`--config-drift-file=${driftFile}`],
    });
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      const observer = observe(session.events);
      await session.execute(fixture.turn("Turn 1"));
      await observer.waitFor("run.completed");

      // External config changes on disk before turn 2.
      await writeFile(driftFile, JSON.stringify({ developer_instructions: "v2-updated" }));

      await session.execute(fixture.turn("Turn 2 after config drift"));
      await session.stop();

      const captured = await fixture.capture();
      const methods = captured.map((entry) => entry.method).filter(Boolean);
      expect(methods).toContain("thread/unsubscribe");
      expect(methods).toContain("thread/resume");
      expect(fixture.logs.some((entry) => entry.event === "codex.warm.config-drift-reload")).toBe(
        true,
      );
      const pids = new Set(
        captured
          .filter((entry) => entry.fakeCodexProcess)
          .map((entry) => (entry.fakeCodexProcess as { pid: number }).pid),
      );
      expect(pids.size).toBe(1);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("reloads cleanly via unload + resume when rebind() changes commandEnvironment instead of throwing", async () => {
    const fixture = await setupParity("reasoning", {
      commandEnvironment: { OPENSTEER_MODE: "initial" },
    });
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      await session.execute(fixture.turn("Turn 1"));

      const updatedContext = fixture.makeContext({
        commandEnvironment: { OPENSTEER_MODE: "updated" },
        threadId: fixture.context.threadId,
        threadStateDirectory: fixture.context.threadStateDirectory,
      });
      // Must NOT throw on commandEnvironment drift.
      session.rebind!(updatedContext);

      await session.execute(
        fixture.turn("Turn 2 with updated commandEnvironment", {
          environment: updatedContext.environment,
        }),
      );
      await session.stop();

      const captured = await fixture.capture();
      const resumed = captured.find((entry) => entry.method === "thread/resume") as {
        params?: { config?: Record<string, unknown> };
      };
      expect(resumed?.params?.config?.["shell_environment_policy.set"]).toMatchObject({
        OPENSTEER_MODE: "updated",
      });
      expect(fixture.logs.some((entry) => entry.event === "codex.warm.config-drift-reload")).toBe(
        true,
      );
    } finally {
      await fixture.adapter.close();
    }
  });

  it("reconciles exited running commandExecution items via thread/backgroundTerminals/list", async () => {
    const exited = await setupParity("dangling-running-command");
    try {
      const session = await exited.adapter.startSession(exited.context);
      const observer = observe(session.events);
      await session.execute(exited.turn("Start command that exits without completion"));
      await observer.waitFor("run.completed");
      await session.stop();
      const completedTool = observer.events.find((event) => event.type === "tool.completed");
      expect(completedTool?.data).toMatchObject({
        callId: "bg-cmd-1",
        isError: true,
        outcome: "cancelled",
      });
    } finally {
      await exited.adapter.close();
    }

    const live = await setupParity("live-background-command");
    try {
      const session = await live.adapter.startSession(live.context);
      const observer = observe(session.events);
      await session.execute(live.turn("Start background command that stays alive"));
      await observer.waitFor("run.completed");
      await session.stop();
      expect(observer.events.some((event) => event.type === "tool.completed")).toBe(false);
    } finally {
      await live.adapter.close();
    }

    const unsupported = await setupParity("background-terminals-unsupported");
    try {
      const session = await unsupported.adapter.resumeSession(
        "codex-thread-1",
        unsupported.context,
      );
      const observer = observe(session.events);
      await session.execute(unsupported.turn("Resume when backgroundTerminals/list is -32601"));
      await observer.waitFor("run.completed");
      await session.stop();
      const captured = await unsupported.capture();
      // Only attempted once, then cleanly disabled for this server.
      expect(
        captured.filter((entry) => entry.method === "thread/backgroundTerminals/list"),
      ).toHaveLength(1);
    } finally {
      await unsupported.adapter.close();
    }
  });
});

describe("Codex usage-limit classification, reset parsing & protocol logging (T3 parity)", () => {
  it("classifies rateLimitExceeded, responseTooManyFailedAttempts 429, and usage-limit prose accurately", () => {
    expect(isCodexUsageLimitError("rateLimitExceeded", "rateLimitExceeded", "")).toBe(true);
    expect(
      isCodexUsageLimitError(
        "responseTooManyFailedAttempts",
        { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
        "",
      ),
    ).toBe(true);
    expect(
      isCodexUsageLimitError(
        "httpConnectionFailed",
        { httpConnectionFailed: { httpStatusCode: 429 } },
        "You've hit your usage limit. Try again at 3:15 PM.",
      ),
    ).toBe(true);
    expect(
      isCodexUsageLimitError(
        "httpConnectionFailed",
        { httpConnectionFailed: { httpStatusCode: 429 } },
        "Too many requests",
      ),
    ).toBe(false);

    const err = new OpensteerError({
      code: "harness_error",
      details: { codexError: { codexErrorInfo: "rateLimitExceeded" } },
      message: "Rate limit exceeded",
    });
    expect(codexErrorCode(err)).toBe(harnessUsageLimitFailureCode);
  });

  it("parses reset timestamps from messages and prefers live rate-limit snapshots", () => {
    const nowMs = Date.parse("2026-08-22T14:00:00.000Z");
    // 3:15 PM UTC + 1m rounding => 15:16:00Z
    expect(
      codexMessageResetAt("You've hit your usage limit. Try again at 3:15 PM.", nowMs, "UTC"),
    ).toBe("2026-08-22T15:16:00.000Z");
    // Past clock time rolls to next day
    expect(codexMessageResetAt("Try again at 10:00 AM.", nowMs, "UTC")).toBe(
      "2026-08-23T10:01:00.000Z",
    );
    // Explicit month/day (both Codex formats)
    expect(codexMessageResetAt("Try again at Oct 29th, 2026 9:30 AM.", nowMs, "UTC")).toBe(
      "2026-10-29T09:31:00.000Z",
    );
    expect(codexMessageResetAt("Try again at 9:30 AM on Oct 29.", nowMs, "UTC")).toBe(
      "2026-10-29T09:31:00.000Z",
    );

    const snapshot = {
      limitId: "codex",
      primary: { resetsAt: 1900000000, usedPercent: 100, windowDurationMins: 300 },
      rateLimitReachedType: "usage_limit_reached",
    };
    expect(activeCodexUsageLimit(snapshot, nowMs)).toEqual({
      resetAt: new Date(1900000000 * 1000).toISOString(),
    });
    expect(
      codexUsageLimitResetAt({
        message: "Try again at 3:15 PM.",
        nowMs,
        providerCode: "usageLimitExceeded",
        rateLimits: snapshot,
        tz: "UTC",
      }),
    ).toBe(new Date(1900000000 * 1000).toISOString());
  });

  it("maps rateLimitExceeded, responseTooManyFailedAttempts 429, and quota-verified stalled 429 to harness_usage_limit", async () => {
    const rateLimit = await setupParity("rate-limit-exceeded");
    try {
      const session = await rateLimit.adapter.startSession(rateLimit.context);
      const observer = observe(session.events);
      await session.execute(rateLimit.turn("Hit rate limit"));
      const failed = await observer.waitFor("run.failed");
      expect(failed.data).toMatchObject({
        code: harnessUsageLimitFailureCode,
        retryable: true,
        usageLimitResetAt: new Date(1900000000 * 1000).toISOString(),
      });
      await session.stop();
    } finally {
      await rateLimit.adapter.close();
    }

    const tooMany = await setupParity("too-many-failed-attempts-429");
    try {
      const session = await tooMany.adapter.startSession(tooMany.context);
      const observer = observe(session.events);
      await session.execute(tooMany.turn("Hit too many failed attempts"));
      const failed = await observer.waitFor("run.failed");
      expect(failed.data.code).toBe(harnessUsageLimitFailureCode);
      expect(failed.data.usageLimitResetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      await session.stop();
    } finally {
      await tooMany.adapter.close();
    }

    const exhausted429 = await setupParity("retry-budget-429-exhausted", { retryBudgetMs: 80 });
    try {
      const session = await exhausted429.adapter.startSession(exhausted429.context);
      const observer = observe(session.events);
      await session.execute(exhausted429.turn("Hit exhausted 429"));
      const failed = await observer.waitFor("run.failed");
      expect(failed.data).toMatchObject({
        code: harnessUsageLimitFailureCode,
        retryable: true,
        usageLimitResetAt: new Date(1900000000 * 1000).toISOString(),
      });
      await session.stop();
    } finally {
      await exhausted429.adapter.close();
    }
  });

  it("writes redacted protocol logs when context.protocolLogDirectory is configured", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "opensteer-codex-proto-log-"));
    temporaryDirectories.push(logDir);
    const fixture = await setupParity("stray-stdout-and-unknown-id", {
      protocolLogDirectory: logDir,
    });
    try {
      const session = await fixture.adapter.startSession(fixture.context);
      const observer = observe(session.events);
      await session.execute(fixture.turn("Record protocol traffic"));
      await observer.waitFor("run.completed");
      await session.stop();

      const files = await readdir(logDir);
      const logFile = files.find((name) => name.startsWith("events.codex."));
      expect(logFile).toBeDefined();
      const contents = await readFile(join(logDir, logFile!), "utf8");
      expect(contents).toContain("thread/start");
      expect(contents).toContain("turn/start");
      expect(contents).toContain("stray_stdout");
      expect(contents).toContain("unknown_response_id");
      expect(contents).not.toContain("test-agent-tools-secret-token");
    } finally {
      await fixture.adapter.close();
    }
  });
});
