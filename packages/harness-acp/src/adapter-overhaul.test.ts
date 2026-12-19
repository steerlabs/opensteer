import { RequestError } from "@agentclientprotocol/sdk";
import {
  ModelSelectionSchema,
  OpensteerError,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  Deferred,
  type HarnessEvent,
  type HarnessRunInput,
  type HarnessSessionContext,
  type SupervisedProcess,
} from "@opensteer/harness";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpHarnessAdapter } from "./adapter.js";
import type { AcpProtocolClient, AcpProtocolHandlers } from "./protocol.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSessionContext(
  dir: string,
  overrides: Partial<HarnessSessionContext> = {},
): HarnessSessionContext {
  return {
    accessMode: "approval-required",
    agentTools: {
      instructions: "test",
      skills: [],
      token: "tok-secret-1234",
      tools: [],
      toolsRevision: "v1",
      url: "http://127.0.0.1:4321/mcp",
    },
    commandEnvironment: {},
    environment: { PATH: process.env.PATH ?? "" },
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance") as HarnessInstanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "Local machine",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "default-model",
      options: {},
      providerId: "test",
    }),
    personalContext: true,
    personLineage: true,
    platformGuide: "",
    providerState: {
      continuationKey: "store-1",
      kind: "isolated",
      privateStateRoot: dir,
      providerHomeDirectory: dir,
      store: { directory: dir, id: "store-1" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(dir, "state"),
    workspacePath: dir,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [dir],
    ...overrides,
  };
}

function makeTurn(text: string, overrides: Partial<HarnessRunInput> = {}): HarnessRunInput {
  return {
    context: {
      assignment: null,
      startedAt: new Date().toISOString(),
      threadState: { previousAssignment: null, previousRun: null },
    },
    environment: { PATH: process.env.PATH ?? "" },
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
    ...overrides,
  };
}

function observe(stream: AsyncIterable<HarnessEvent>) {
  const events: HarnessEvent[] = [];
  const done = (async () => {
    for await (const event of stream) events.push(event);
  })();
  return { done, events };
}

function makeFakeProc() {
  const stderr = new PassThrough();
  const exited = new Deferred<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>();
  let terminated = 0;
  const proc: SupervisedProcess = {
    child: {
      stderr,
      stdin: new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
      stdout: new PassThrough(),
    } as unknown as SupervisedProcess["child"],
    exited: exited.promise,
    stderr: (async function* () {})(),
    stdout: (async function* () {})(),
    terminate: async () => {
      terminated += 1;
      stderr.end();
      exited.resolve({ code: 0, signal: null });
    },
  };
  return { exited, getTerminated: () => terminated, proc, stderr };
}

afterEach(async () => {
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("ACP adapter runtime hardening", () => {
  it("enforces cancelTimeout on wait-for-prompt cancel so a hung agent never deadlocks", async () => {
    const dir = await makeTempDir("acp-cancel-timeout-");
    const ctx = makeSessionContext(dir);
    const { proc, getTerminated } = makeFakeProc();
    let promptWritten = false;
    let cancelCalled = false;

    const adapter = new AcpHarnessAdapter(
      ctx.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "HungCancel ACP",
        hooks: {
          classifyError: (e) =>
            e instanceof OpensteerError
              ? e
              : new OpensteerError({ code: "harness_error", message: String(e) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: [],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: "unused",
        }),
        policy: {
          cancel: { behavior: "wait-for-prompt", timeoutMs: 40 },
          clientCapabilities: { elicitation: false, fileSystem: "none", terminal: false },
          clientInfo: { name: "opensteer", version: "1.0.0" },
          eagerAuthentication: false,
          inactivityTimeoutMs: 0,
          initializeDeadlineMs: 1_000,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      },
      {
        createClient: (): AcpProtocolClient => ({
          authenticate: async () => undefined,
          cancel: async () => {
            cancelCalled = true;
          },
          close: () => undefined,
          closeSession: async () => undefined,
          initialize: async () => ({
            agentCapabilities: { mcpCapabilities: { http: true } },
            authMethods: [],
            metadata: {},
            protocolVersion: 1,
          }),
          logout: async () => undefined,
          newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-cancel" }),
          prompt: async (_sid, _blocks, _sig, opts) => {
            opts?.onWritten?.();
            promptWritten = true;
            return new Promise(() => undefined); // Never resolves even after cancel!
          },
          resumeSession: async (ref) => ({ configOptions: [], metadata: {}, sessionId: ref }),
          setConfigOption: async () => [],
          setMode: async () => undefined,
          setModel: async () => undefined,
          version: 1,
        }),
        spawn: () => proc,
      },
    );

    const session = await adapter.startSession(ctx);
    const obs = observe(session.events);
    const controller = new AbortController();
    const running = session.execute(makeTurn("hang", { signal: controller.signal }));
    await vi.waitFor(() => expect(promptWritten).toBe(true));
    controller.abort(new Error("user stopped"));
    await running;

    expect(cancelCalled).toBe(true);
    expect(getTerminated()).toBeGreaterThanOrEqual(1);
    expect(obs.events.some((e) => e.type === "run.interrupted")).toBe(true);
    expect(await session.releaseForReuse?.()).toBe(false);

    await session.stop();
    await obs.done;
    await adapter.close();
  });

  it("triggers the inactivity watchdog on silent prompts and honors checkInactivityCompletion", async () => {
    const dir = await makeTempDir("acp-inactivity-");

    // 1. Default timeout fails and retires the silent process.
    {
      const ctx = makeSessionContext(dir);
      const { proc, getTerminated } = makeFakeProc();
      const adapter = new AcpHarnessAdapter(
        ctx.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Silent ACP",
          hooks: {
            classifyError: (e) =>
              e instanceof OpensteerError
                ? e
                : new OpensteerError({ code: "harness_error", message: String(e) }),
            permissionChoices: () => [],
          },
          launch: ({ context }) => ({
            args: [],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: "unused",
          }),
          policy: {
            cancel: { behavior: "wait-for-prompt" },
            clientCapabilities: { elicitation: false, fileSystem: "none", terminal: false },
            clientInfo: { name: "opensteer", version: "1.0.0" },
            eagerAuthentication: false,
            inactivityTimeoutMs: 40,
            initializeDeadlineMs: 1_000,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          createClient: (): AcpProtocolClient => ({
            authenticate: async () => undefined,
            cancel: async () => undefined,
            close: () => undefined,
            closeSession: async () => undefined,
            initialize: async () => ({
              agentCapabilities: { mcpCapabilities: { http: true } },
              authMethods: [],
              metadata: {},
              protocolVersion: 1,
            }),
            logout: async () => undefined,
            newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-silent" }),
            prompt: async (_sid, _blocks, _sig, opts) => {
              opts?.onWritten?.();
              return new Promise(() => undefined);
            },
            resumeSession: async (ref) => ({ configOptions: [], metadata: {}, sessionId: ref }),
            setConfigOption: async () => [],
            setMode: async () => undefined,
            setModel: async () => undefined,
            version: 1,
          }),
          spawn: () => proc,
        },
      );
      const session = await adapter.startSession(ctx);
      const obs = observe(session.events);
      await session.execute(makeTurn("silent"));
      expect(getTerminated()).toBeGreaterThanOrEqual(1);
      expect(obs.events.find((e) => e.type === "run.failed")).toMatchObject({
        data: {
          code: "timeout",
          message: expect.stringContaining("sent nothing"),
          retryable: true,
        },
      });
      await session.stop();
      await obs.done;
      await adapter.close();
    }

    // 2. checkInactivityCompletion returning "completed" (e.g. Antigravity SQLite plannerFinal) completes cleanly.
    {
      const ctx = makeSessionContext(dir);
      const { proc } = makeFakeProc();
      const adapter = new AcpHarnessAdapter(
        ctx.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "PlannerFinal ACP",
          hooks: {
            checkInactivityCompletion: async () => "completed" as const,
            classifyError: (e) =>
              e instanceof OpensteerError
                ? e
                : new OpensteerError({ code: "harness_error", message: String(e) }),
            permissionChoices: () => [],
          },
          launch: ({ context }) => ({
            args: [],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: "unused",
          }),
          policy: {
            cancel: { behavior: "wait-for-prompt" },
            clientCapabilities: { elicitation: false, fileSystem: "none", terminal: false },
            clientInfo: { name: "opensteer", version: "1.0.0" },
            eagerAuthentication: false,
            inactivityTimeoutMs: 40,
            initializeDeadlineMs: 1_000,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          createClient: (): AcpProtocolClient => ({
            authenticate: async () => undefined,
            cancel: async () => undefined,
            close: () => undefined,
            closeSession: async () => undefined,
            initialize: async () => ({
              agentCapabilities: { mcpCapabilities: { http: true } },
              authMethods: [],
              metadata: {},
              protocolVersion: 1,
            }),
            logout: async () => undefined,
            newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-final" }),
            prompt: async (_sid, _blocks, _sig, opts) => {
              opts?.onWritten?.();
              return new Promise(() => undefined);
            },
            resumeSession: async (ref) => ({ configOptions: [], metadata: {}, sessionId: ref }),
            setConfigOption: async () => [],
            setMode: async () => undefined,
            setModel: async () => undefined,
            version: 1,
          }),
          spawn: () => proc,
        },
      );
      const session = await adapter.startSession(ctx);
      const obs = observe(session.events);
      await session.execute(makeTurn("finished in sqlite"));
      expect(obs.events.some((e) => e.type === "run.completed")).toBe(true);
      await session.stop();
      await obs.done;
      await adapter.close();
    }
  });

  it("preserves startup metadata during session/load replay, supports replay-idle readiness, and auto-authenticates on -32000", async () => {
    const dir = await makeTempDir("acp-load-harden-");
    const ctx = makeSessionContext(dir);
    const { proc } = makeFakeProc();
    let capturedSnapshot:
      | { configOptions: readonly unknown[]; modes?: unknown; metadata: Record<string, unknown> }
      | undefined;
    const authCalls: string[] = [];
    let resumeAttempts = 0;

    const adapter = new AcpHarnessAdapter(
      ctx.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Load ACP",
        hooks: {
          classifyError: (e) =>
            e instanceof OpensteerError
              ? e
              : new OpensteerError({ code: "harness_error", message: String(e) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: [],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: "unused",
        }),
        policy: {
          cancel: { behavior: "cancel-and-kill" },
          clientCapabilities: { elicitation: false, fileSystem: "none", terminal: false },
          clientInfo: { name: "opensteer", version: "1.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 1_000,
          model: {
            configure: async (_client, snapshot) => {
              capturedSnapshot = snapshot;
            },
            type: "discovered",
          },
          protocolVersion: 1,
          resume: { method: "load", suppressReplay: true },
          sessionLoadReplayIdleGapMs: 35,
          sessionLoadReplayIdleReadiness: true,
        },
      },
      {
        createClient: ({ handlers }): AcpProtocolClient => ({
          authenticate: async (methodId) => {
            authCalls.push(methodId);
          },
          cancel: async () => undefined,
          close: () => undefined,
          closeSession: async () => undefined,
          initialize: async () => ({
            agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
            authMethods: [{ id: "auto-agent-auth", name: "Agent Auth" }],
            metadata: {},
            protocolVersion: 1,
          }),
          logout: async () => undefined,
          newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-new" }),
          prompt: async (_sid, _blocks, _sig, opts) => {
            opts?.onWritten?.();
            return { stopReason: "end_turn" };
          },
          resumeSession: async (reference) => {
            resumeAttempts += 1;
            if (resumeAttempts === 1) {
              throw new RequestError(-32000, "Authentication required");
            }
            // Emit replay transcript (must be suppressed) + startup metadata (must be preserved)
            // and never resolve the RPC so replay-idle readiness kicks in after 35ms!
            handlers.update(reference, {
              content: { text: "old replayed text", type: "text" },
              sessionUpdate: "agent_message_chunk",
            });
            handlers.update(reference, {
              configOptions: [
                {
                  currentValue: "m-replayed",
                  id: "model",
                  name: "Model",
                  options: [{ name: "M", value: "m-replayed" }],
                  type: "select",
                },
              ],
              sessionUpdate: "config_option_update",
            });
            handlers.update(reference, {
              currentModeId: "plan",
              sessionUpdate: "current_mode_update",
            });
            handlers.update(reference, {
              availableCommands: [{ description: "Compact", name: "compact" }],
              sessionUpdate: "available_commands_update",
            });
            return new Promise(() => undefined);
          },
          setConfigOption: async () => [],
          setMode: async () => undefined,
          setModel: async () => undefined,
          version: 1,
        }),
        spawn: () => proc,
      },
    );

    const session = await adapter.resumeSession("sess-load-1", ctx);
    expect(authCalls).toEqual(["auto-agent-auth"]);
    expect(resumeAttempts).toBe(2);
    expect(capturedSnapshot).toMatchObject({
      configOptions: [{ currentValue: "m-replayed", id: "model" }],
      metadata: {
        availableCommands: [{ description: "Compact", name: "compact" }],
        replayIdleReady: true,
      },
      modes: { currentModeId: "plan" },
    });

    await session.stop();
    await adapter.close();
  });

  it("filters empty text blocks, sniffs image magic bytes, keeps reusable watchPromptOutcome failures reusable, sets PYTHONUNBUFFERED, and writes protocol logs + stderr tail on exit", async () => {
    const dir = await makeTempDir("acp-prompt-and-logs-");
    const logDir = join(dir, "protocol-logs");
    await mkdir(logDir, { recursive: true });

    // PNG bytes intentionally mislabeled as image/jpeg.
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const imgPath = join(dir, "mislabeled.jpg");
    await writeFile(imgPath, pngBytes);
    const attachment = {
      id: "att_img",
      kind: "image" as const,
      mediaType: "image/jpeg",
      name: "mislabeled.jpg",
      sha256: createHash("sha256").update(pngBytes).digest("hex"),
      sizeBytes: pngBytes.length,
    };

    const ctx = makeSessionContext(dir, { protocolLogDirectory: logDir });
    const { proc, stderr, exited } = makeFakeProc();
    let capturedEnv: Readonly<Record<string, string>> | undefined;
    let capturedBlocks: readonly unknown[] | undefined;
    let outcomeCount = 0;

    const adapter = new AcpHarnessAdapter(
      ctx.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Reusable ACP",
        hooks: {
          classifyError: (e) =>
            e instanceof OpensteerError
              ? e
              : new OpensteerError({ code: "harness_error", message: String(e) }),
          permissionChoices: () => [],
          watchPromptOutcome: async () => async () => {
            outcomeCount += 1;
            if (outcomeCount === 1) {
              // Reusable 429 rate-limit failure must NOT call latchUnusable()!
              return {
                error: new OpensteerError({
                  code: harnessUsageLimitFailureCode,
                  message: "429 Too Many Requests",
                  retryable: true,
                }),
              };
            }
            return {
              error: new OpensteerError({
                code: harnessSessionBrokenFailureCode,
                message: "Corrupted thinking signature",
                retryable: true,
              }),
            };
          },
        },
        launch: ({ context }) => ({
          args: [],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: "unused",
        }),
        policy: {
          cancel: { behavior: "cancel-and-kill" },
          clientCapabilities: { elicitation: false, fileSystem: "none", terminal: false },
          clientInfo: { name: "opensteer", version: "1.0.0" },
          eagerAuthentication: false,
          inactivityTimeoutMs: 0,
          initializeDeadlineMs: 1_000,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      },
      {
        createClient: ({ protocolLogger }): AcpProtocolClient => ({
          authenticate: async () => undefined,
          cancel: async () => undefined,
          close: () => undefined,
          closeSession: async () => undefined,
          initialize: async () => {
            protocolLogger?.logOutgoing("initialize", { protocolVersion: 1 });
            return {
              agentCapabilities: {
                mcpCapabilities: { http: true },
                promptCapabilities: { image: true },
              },
              authMethods: [],
              metadata: {},
              protocolVersion: 1,
            };
          },
          logout: async () => undefined,
          newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-reuse" }),
          prompt: async (_sid, blocks, _sig, opts) => {
            capturedBlocks = blocks;
            opts?.onWritten?.();
            return { stopReason: "end_turn" };
          },
          resumeSession: async (ref) => ({ configOptions: [], metadata: {}, sessionId: ref }),
          setConfigOption: async () => [],
          setMode: async () => undefined,
          setModel: async () => undefined,
          version: 1,
        }),
        spawn: (launch) => {
          capturedEnv = launch.environment;
          return proc;
        },
      },
    );

    const session = await adapter.startSession(ctx);
    const obs = observe(session.events);
    expect(capturedEnv?.PYTHONUNBUFFERED).toBe("1");

    // Turn 1: empty text + mislabeled PNG image + reusable 429 outcome failure.
    await session.execute({
      ...makeTurn(""),
      attachments: new Map([[attachment.id, { attachment, path: imgPath }]]),
      inputs: [
        {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [
            { text: "", type: "text" },
            {
              artifactId: attachment.id,
              mediaType: "image/jpeg",
              name: attachment.name,
              type: "artifact",
            },
          ],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      ],
    });

    // Empty text blocks filtered out; image MIME sniffed to image/png!
    expect(
      capturedBlocks?.some(
        (b) =>
          typeof b === "object" &&
          b !== null &&
          (b as { type?: string; text?: string }).type === "text" &&
          (b as { text?: string }).text === "",
      ),
    ).toBe(false);
    expect(capturedBlocks).toContainEqual({
      data: pngBytes.toString("base64"),
      mimeType: "image/png",
      type: "image",
    });

    // Reusable 429 failure MUST NOT poison the session!
    expect(await session.releaseForReuse?.()).toBe(true);

    // Turn 2: harness_session_broken MUST latch unusable!
    await session.execute(makeTurn("second turn"));
    expect(await session.releaseForReuse?.()).toBe(false);

    // Emit crash stderr with a secret right before unexpected exit, verify flush + redaction.
    stderr.write("fatal crash Bearer tok-secret-1234\n");
    stderr.end();
    exited.resolve({ code: 137, signal: null });
    await expect(obs.done).rejects.toMatchObject({
      code: "harness_error",
      message: expect.stringMatching(/ACP process exited \(137\):.*fatal crash.*\[REDACTED\]/u),
    });

    await session.stop();
    await adapter.close();

    // Protocol logger wrote redacted NDJSON file in protocolLogDirectory.
    const files = await readdir(logDir);
    expect(files.some((f) => f.startsWith("events.") && f.endsWith(".log"))).toBe(true);
    const logContent = await readFile(join(logDir, files[0]!), "utf8");
    expect(logContent).toContain('"event":"initialize"');
    expect(logContent).toContain("fatal crash");
    expect(logContent).not.toContain("tok-secret-1234");
  });

  it("disallows steering while an elicitation request is pending", async () => {
    const dir = await makeTempDir("acp-steer-elicit-");
    const ctx = makeSessionContext(dir);
    const { proc } = makeFakeProc();
    let handlersRef: AcpProtocolHandlers | undefined;
    const promptDone = new Deferred<{ readonly stopReason: string }>();

    const adapter = new AcpHarnessAdapter(
      ctx.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "SteerGuard ACP",
        hooks: {
          classifyError: (e) =>
            e instanceof OpensteerError
              ? e
              : new OpensteerError({ code: "harness_error", message: String(e) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: [],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: "unused",
        }),
        policy: {
          cancel: { behavior: "wait-for-prompt" },
          clientCapabilities: { elicitation: true, fileSystem: "none", terminal: false },
          clientInfo: { name: "opensteer", version: "1.0.0" },
          eagerAuthentication: false,
          inactivityTimeoutMs: 0,
          initializeDeadlineMs: 1_000,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ({ handlers }): AcpProtocolClient => {
          handlersRef = handlers;
          return {
            authenticate: async () => undefined,
            cancel: async () => undefined,
            close: () => undefined,
            closeSession: async () => undefined,
            initialize: async () => ({
              agentCapabilities: { mcpCapabilities: { http: true } },
              authMethods: [],
              metadata: {},
              protocolVersion: 1,
            }),
            logout: async () => undefined,
            newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-elicit" }),
            prompt: async (_sid, _blocks, _sig, opts) => {
              opts?.onWritten?.();
              return promptDone.promise;
            },
            resumeSession: async (ref) => ({ configOptions: [], metadata: {}, sessionId: ref }),
            setConfigOption: async () => [],
            setMode: async () => undefined,
            setModel: async () => undefined,
            version: 1,
          };
        },
        spawn: () => proc,
      },
    );

    const session = await adapter.startSession(ctx);
    const obs = observe(session.events);
    const running = session.execute(makeTurn("start"));
    await vi.waitFor(() => expect(handlersRef).toBeDefined());

    const elicitPromise = handlersRef!.elicitation(
      {
        message: "Need info",
        mode: "form",
        requestedSchema: {
          properties: { name: { title: "Name", type: "string" } },
          required: ["name"],
          type: "object",
        },
        sessionId: "s-elicit",
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(obs.events.some((e) => e.type === "request.opened")).toBe(true));

    await expect(
      session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "blocked steer", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const reqEvent = obs.events.find((e) => e.type === "request.opened");
    if (reqEvent?.type === "request.opened") {
      await session.resolveRequest(reqEvent.data.request.id, {
        answers: { name: ["Alice"] },
        kind: "form",
      });
    }
    await elicitPromise;
    promptDone.resolve({ stopReason: "end_turn" });
    await running;
    await session.stop();
    await obs.done;
    await adapter.close();
  });

  it("passes client terminal/create launches through the current context wrapProcessLaunch", async () => {
    const dir = await makeTempDir("acp-terminal-wrap-");
    const wrappedCalls: Array<{ readonly args: readonly string[]; readonly executable: string }> = [];
    const spawnedCalls: Array<{
      readonly args: readonly string[];
      readonly environment: Readonly<Record<string, string>>;
      readonly executable: string;
    }> = [];
    const ctx = makeSessionContext(dir, {
      wrapProcessLaunch: (launch) => {
        wrappedCalls.push({ args: launch.args, executable: launch.executable });
        return {
          ...launch,
          args: ["--wrapped", launch.executable, ...launch.args],
          environment: {
            ...launch.environment,
            OPENSTEER_WRAPPED_SCOPE: "run-scope-1",
          },
          executable: "/usr/bin/env",
        };
      },
    });
    const { proc } = makeFakeProc();
    const { proc: termProc, exited: termExited } = makeFakeProc();
    let handlersRef: Parameters<AcpAdapterDependencies["createClient"]>[0]["handlers"] | undefined;
    let spawnCount = 0;

    const adapter = new AcpHarnessAdapter(
      ctx.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Terminal Wrap ACP",
        hooks: {
          classifyError: (e) =>
            e instanceof OpensteerError
              ? e
              : new OpensteerError({ code: "harness_error", message: String(e) }),
          permissionChoices: () => [],
        },
        launch: () => ({
          args: ["--acp"],
          cwd: dir,
          environment: {},
          executable: "/fake/acp-agent",
        }),
        policy: {
          cancel: { behavior: "wait-for-prompt" },
          clientCapabilities: { fileSystem: "none", terminal: true },
          clientInfo: { name: "opensteer", version: "1.0.0" },
          eagerAuthentication: false,
          inactivityTimeoutMs: 0,
          initializeDeadlineMs: 1_000,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "load", suppressReplay: true },
          steering: "prompt",
        },
      },
      {
        createClient: ({ handlers }): AcpProtocolClient => {
          handlersRef = handlers;
          return {
            authenticate: async () => undefined,
            cancel: async () => undefined,
            close: () => undefined,
            closeSession: async () => undefined,
            initialize: async () => ({
              agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
              authMethods: [],
              metadata: {},
              protocolVersion: 1,
            }),
            logout: async () => undefined,
            newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "s-term" }),
            prompt: async () => ({ stopReason: "end_turn" }),
            resumeSession: async (ref) => ({ configOptions: [], metadata: {}, sessionId: ref }),
            setConfigOption: async () => [],
            setMode: async () => undefined,
            setModel: async () => undefined,
            version: 1,
          };
        },
        spawn: (options) => {
          spawnCount += 1;
          if (spawnCount === 1) return proc;
          spawnedCalls.push({
            args: options.args,
            environment: options.environment ?? {},
            executable: options.executable,
          });
          return termProc;
        },
      },
    );

    const session = await adapter.startSession(ctx);
    expect(handlersRef?.terminal).toBeDefined();
    const created = await handlersRef!.terminal!.create({
      args: ["hello"],
      command: "echo",
      sessionId: "s-term",
    });
    expect(created.terminalId).toMatch(/^opensteer-term-/u);
    expect(wrappedCalls.some((call) => call.executable === "echo")).toBe(true);
    expect(spawnedCalls).toEqual([
      expect.objectContaining({
        args: ["--wrapped", "echo", "hello"],
        environment: expect.objectContaining({ OPENSTEER_WRAPPED_SCOPE: "run-scope-1" }),
        executable: "/usr/bin/env",
      }),
    ]);

    termExited.resolve({ code: 0, signal: null });
    await session.stop();
    await adapter.close();
  });
});
