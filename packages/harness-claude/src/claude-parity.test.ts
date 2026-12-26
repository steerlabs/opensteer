import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  McpServerConfig,
  McpSetServersResult,
  Options,
  SDKMessage,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ModelSelectionSchema,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  usageLimitContinuationCause,
  type ThreadAccessMode,
} from "@opensteer/core";
import type {
  HarnessEvent,
  HarnessInput,
  HarnessSession,
  HarnessSessionContext,
} from "@opensteer/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_CONVERSATION_NOT_FOUND_PREFIX,
  CLAUDE_ROOT_REFUSAL_TEXT,
  parseGatewayCooldownResetAt,
  stripEdeDiagnostics,
  withoutClaudeCanUseToolShadowedWarning,
} from "./claude-errors.js";
import {
  ClaudeHarnessDriver,
  type ClaudeAgentSdk,
  type ClaudeHarnessDependencies,
  type ClaudeQueryHandle,
} from "./claude-driver.js";
import { claudeResumeSessionAt, claudeTranscriptHasUnseenMessages } from "./claude-resume.js";
import { TESTED_CLAUDE_CODE_VERSION } from "./config.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "claude-parity-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function asMessage(value: Record<string, unknown>): SDKMessage {
  return value as unknown as SDKMessage;
}

function initFrame(
  sessionId: string,
  overrides: Readonly<Record<string, unknown>> = {},
): SDKMessage {
  return asMessage({
    apiKeySource: "user",
    capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1"],
    claude_code_version: TESTED_CLAUDE_CODE_VERSION,
    cwd: "/workspace",
    fast_mode_state: "off",
    mcp_servers: [],
    model: "sonnet",
    output_style: "default",
    permissionMode: "default",
    plugins: [],
    session_id: sessionId,
    skills: [],
    slash_commands: [],
    subtype: "init",
    tools: ["Read", "Bash", "AskUserQuestion"],
    type: "system",
    uuid: randomUUID(),
    ...overrides,
  });
}

function successFrame(
  sessionId: string,
  result: string,
  overrides: Readonly<Record<string, unknown>> = {},
): SDKMessage {
  return asMessage({
    duration_api_ms: 1,
    duration_ms: 2,
    is_error: false,
    modelUsage: {},
    num_turns: 1,
    permission_denials: [],
    result,
    session_id: sessionId,
    stop_reason: "end_turn",
    subtype: "success",
    total_cost_usd: 0,
    type: "result",
    usage: {},
    uuid: randomUUID(),
    ...overrides,
  });
}

function errorResultFrame(
  sessionId: string,
  errors: readonly string[],
  overrides: Readonly<Record<string, unknown>> = {},
): SDKMessage {
  return asMessage({
    duration_api_ms: 0,
    duration_ms: 1,
    errors: [...errors],
    is_error: true,
    modelUsage: {},
    num_turns: 0,
    permission_denials: [],
    session_id: sessionId,
    stop_reason: null,
    subtype: "error_during_execution",
    total_cost_usd: 0,
    type: "result",
    usage: {},
    uuid: randomUUID(),
    ...overrides,
  });
}

function scriptedHandle(
  frames: readonly SDKMessage[],
  extras: Partial<ClaudeQueryHandle> = {},
): ClaudeQueryHandle {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame;
    },
    close() {},
    interrupt: async () => undefined,
    stopTask: async () => undefined,
    ...extras,
  };
}

function failingHandle(
  fn: () => Promise<never>,
  extras: Partial<ClaudeQueryHandle> = {},
): ClaudeQueryHandle {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => fn(),
      };
    },
    close() {},
    interrupt: async () => undefined,
    stopTask: async () => undefined,
    ...extras,
  };
}

function generatedHandle(
  generator: () => AsyncGenerator<SDKMessage, void>,
  extras: Partial<ClaudeQueryHandle> = {},
): ClaudeQueryHandle {
  const iterator = generator();
  return {
    [Symbol.asyncIterator]: () => iterator,
    close() {
      void iterator.return(undefined);
    },
    interrupt: async () => undefined,
    stopTask: async () => undefined,
    ...extras,
  };
}

function humanInput(text: string): HarnessInput {
  return {
    author: { displayName: "Person", kind: "human", principalId: "person" },
    content: [{ text, type: "text" }],
    createdAt: "2026-12-19T17:00:00.000Z",
    kind: "input",
    messageId: createId("message"),
  };
}

function providerSessionIdOf(options: Options): string {
  return options.resume ?? options.sessionId ?? randomUUID();
}

function observe(events: AsyncIterable<HarnessEvent>) {
  const list: HarnessEvent[] = [];
  const waiters: Array<() => void> = [];
  const done = (async () => {
    for await (const event of events) {
      list.push(event);
      for (const wake of waiters.splice(0)) wake();
    }
    for (const wake of waiters.splice(0)) wake();
  })();
  return {
    done,
    events: list,
    async waitFor<T extends HarnessEvent["type"]>(
      type: T,
    ): Promise<Extract<HarnessEvent, { type: T }>> {
      for (;;) {
        const found = list.find(
          (event): event is Extract<HarnessEvent, { type: T }> => event.type === type,
        );
        if (found) return found;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
  };
}

async function buildContext(
  root: string,
  overrides: {
    readonly accessMode?: ThreadAccessMode;
    readonly environment?: Readonly<Record<string, string>>;
    readonly protocolLogDirectory?: string;
    readonly providerStateKind?: "ambient" | "isolated";
    readonly claudeConfigDir?: string;
  } = {},
): Promise<HarnessSessionContext> {
  const workspacePath = join(root, "workspace");
  const stateRoot = join(root, "state");
  const claudeHome = overrides.claudeConfigDir ?? join(root, "claude-home");
  const threadId = createId("thread");
  const threadStateDirectory = join(stateRoot, "threads", threadId);
  await mkdir(workspacePath, { recursive: true });
  await mkdir(threadStateDirectory, { recursive: true });
  await mkdir(claudeHome, { recursive: true });
  return {
    accessMode: overrides.accessMode ?? "full-access",
    agentTools: {
      instructions: "",
      skills: [],
      token: "test-token",
      tools: ["opensteer_task_read"],
      toolsRevision: "rev-1",
      url: "http://127.0.0.1:4321/internal/v1/mcp",
    },
    commandEnvironment: {},
    environment: {
      CLAUDE_CONFIG_DIR: claudeHome,
      HOME: root,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...overrides.environment,
    },
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "claude-sonnet-4-6",
      options: {},
      providerId: "anthropic",
    }),
    personalContext: true,
    personLineage: true,
    platformGuide: "Opensteer platform guide.",
    ...(overrides.protocolLogDirectory
      ? { protocolLogDirectory: overrides.protocolLogDirectory }
      : {}),
    providerState: {
      continuationKey: root,
      kind: overrides.providerStateKind ?? "ambient",
      privateStateRoot: stateRoot,
      providerHomeDirectory: overrides.providerStateKind === "isolated" ? claudeHome : undefined,
      store: { directory: join(stateRoot, "store"), id: "test-store" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId,
    threadStateDirectory,
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
  };
}

async function runTurn(
  session: HarnessSession,
  text: string,
  overrides: Partial<HarnessInput> = {},
): Promise<void> {
  await session.execute({
    context: {
      assignment: null,
      startedAt: "2026-12-19T17:00:00.000Z",
      threadState: { previousAssignment: null, previousRun: null },
    },
    environment: {},
    inputs: [{ ...humanInput(text), ...overrides }],
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    requestedBy: createId("user"),
    runId: createId("run"),
    signal: new AbortController().signal,
  });
}

async function openHarness(
  sdk: ClaudeAgentSdk,
  options: {
    readonly accessMode?: ThreadAccessMode;
    readonly dependencies?: Partial<ClaudeHarnessDependencies>;
    readonly environment?: Readonly<Record<string, string>>;
    readonly protocolLogDirectory?: string;
    readonly providerStateKind?: "ambient" | "isolated";
    readonly resumeReference?: string;
    readonly claudeConfigDir?: string;
  } = {},
) {
  const root = await makeTempDir();
  const context = await buildContext(root, options);
  const logs: Array<{
    readonly level: "info" | "warn";
    readonly message: string;
    readonly fields: Readonly<Record<string, string | number | boolean | null>> | undefined;
  }> = [];
  const driver = new ClaudeHarnessDriver({
    executable: options.dependencies?.executable ?? "/opt/opensteer/bin/claude",
    sdk,
    ...options.dependencies,
  });
  const adapter = await driver.create({
    config: {},
    instanceId: context.harnessInstanceId,
    log: (level, message, fields) => logs.push({ level, message, fields }),
    sourceId: "anthropic",
  });
  const session = options.resumeReference
    ? await adapter.resumeSession(options.resumeReference, context)
    : await adapter.startSession(context);
  return { adapter, context, logs, root, session };
}

describe("Claude harness T3 parity overhaul", () => {
  describe("1. Output-only pre-init guard & protocol logging", () => {
    it("ignores passive/plugin/unknown system frames before init and logs them", async () => {
      const logDir = await makeTempDir("claude-proto-log-");
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          const id = providerSessionIdOf(options);
          return scriptedHandle([
            asMessage({
              type: "system",
              subtype: "hook_started",
              hook_id: "vercel-1",
              hook_name: "vercel:SessionStart",
              session_id: id,
            }),
            asMessage({
              type: "system",
              subtype: "future_unknown_plugin_frame",
              detail: "some plugin metadata",
              session_id: id,
            }),
            asMessage({
              type: "auth_status",
              isAuthenticating: false,
              output: [],
              session_id: id,
            }),
            initFrame(id),
            successFrame(id, "Healthy after plugin frames."),
          ]);
        },
      };
      const { adapter, context, session } = await openHarness(sdk, {
        protocolLogDirectory: logDir,
      });
      const observer = observe(session.events);
      await runTurn(session, "Hello");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
      expect(observer.events.find((event) => event.type === "assistant.message")).toMatchObject({
        data: { content: [{ text: "Healthy after plugin frames.", type: "text" }] },
      });

      const logContent = await readFile(
        join(logDir, `events.claude.${context.threadId}.log`),
        "utf8",
      );
      expect(logContent).toContain("pre_init_passive_frame");
      expect(logContent).toContain("future_unknown_plugin_frame");
    });

    it.each([
      {
        name: "assistant",
        frame: (id: string) =>
          asMessage({
            type: "assistant",
            message: { id: "m1", role: "assistant", content: [{ type: "text", text: "early" }] },
            parent_tool_use_id: null,
            session_id: id,
            uuid: randomUUID(),
          }),
        expectedTag: "assistant",
      },
      {
        name: "stream_event",
        frame: (id: string) =>
          asMessage({
            type: "stream_event",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "x" },
            },
            parent_tool_use_id: null,
            session_id: id,
            uuid: randomUUID(),
          }),
        expectedTag: "stream_event",
      },
      {
        name: "user",
        frame: (id: string) =>
          asMessage({
            type: "user",
            message: { role: "user", content: "early" },
            parent_tool_use_id: null,
            session_id: id,
            uuid: randomUUID(),
          }),
        expectedTag: "user",
      },
      {
        name: "result/success",
        frame: (id: string) => successFrame(id, "Premature"),
        expectedTag: "result/success",
      },
    ])(
      "rejects pre-init turn-output frame ($name) with type/subtype in error and protocol log",
      async ({ frame, expectedTag }) => {
        const logDir = await makeTempDir("claude-preinit-err-");
        const sdk: ClaudeAgentSdk = {
          query: ({ options }) => scriptedHandle([frame(providerSessionIdOf(options))]),
        };
        const { adapter, context, session } = await openHarness(sdk, {
          protocolLogDirectory: logDir,
        });
        const observer = observe(session.events);
        await runTurn(session, "Hello");
        const failed = await observer.waitFor("run.failed");
        await session.stop();
        await observer.done;
        await adapter.close();

        expect(failed.data.message).toContain(expectedTag);
        expect(failed.data.message).toContain("before its required initialization event");

        const logContent = await readFile(
          join(logDir, `events.claude.${context.threadId}.log`),
          "utf8",
        );
        expect(logContent).toContain("unexpected_pre_init_output_frame");
        expect(logContent).toContain(expectedTag);
      },
    );
  });

  describe("2. harness_session_broken detection & bounded stderr EOF flush", () => {
    it("emits retryable harness_session_broken before run.started when result.errors reports missing session", async () => {
      const reference = randomUUID();
      const sdk: ClaudeAgentSdk = {
        query: () =>
          scriptedHandle([
            errorResultFrame(reference, [`${CLAUDE_CONVERSATION_NOT_FOUND_PREFIX} ${reference}`]),
          ]),
      };
      const { adapter, session } = await openHarness(sdk, { resumeReference: reference });
      const observer = observe(session.events);
      await runTurn(session, "Continue");
      const failed = await observer.waitFor("run.failed");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(failed.data.code).toBe(harnessSessionBrokenFailureCode);
      expect(failed.data.retryable).toBe(true);
      expect(observer.events.some((event) => event.type === "run.started")).toBe(false);
    });

    it("flushes fast-crash child stderr via waitForStderrTail and emits harness_session_broken", async () => {
      const reference = randomUUID();
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) =>
          failingHandle(async () => {
            const child = options.spawnClaudeCodeProcess!({
              args: [
                "-e",
                `process.stderr.write(${JSON.stringify(`${CLAUDE_CONVERSATION_NOT_FOUND_PREFIX} ${reference}\n`)}); process.exit(1);`,
              ],
              command: process.execPath,
              env: { PATH: process.env.PATH ?? "" },
              signal: new AbortController().signal,
            });
            await new Promise<void>((resolve) => child.once("exit", () => resolve()));
            throw new Error("Claude Code process exited with code 1");
          }),
      };
      const { adapter, session } = await openHarness(sdk, { resumeReference: reference });
      const observer = observe(session.events);
      await runTurn(session, "Continue");
      const failed = await observer.waitFor("run.failed");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(failed.data.code).toBe(harnessSessionBrokenFailureCode);
      expect(failed.data.retryable).toBe(true);
      expect(observer.events.some((event) => event.type === "run.started")).toBe(false);
    });
  });

  describe("3. Two-phase post-init MCP registration with retry & built-in fallback", () => {
    it("starts query without options.mcpServers, awaits initializationResult, and calls setMcpServers before delivering prompt", async () => {
      const timeline: string[] = [];
      const seenOptions: Options[] = [];
      const seenSetMcpCalls: Record<string, McpServerConfig>[] = [];
      const sdk: ClaudeAgentSdk = {
        twoPhaseMcpRegistration: true,
        query: ({ options, prompt }) => {
          seenOptions.push(options);
          const id = providerSessionIdOf(options);
          return generatedHandle(
            async function* () {
              const iter = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
              const first = (await iter.next()).value;
              timeline.push(`prompt:${Boolean(first)}`);
              yield initFrame(id);
              yield successFrame(id, "Registered cleanly.");
            },
            {
              initializationResult: async () => {
                timeline.push("initResult");
                return {};
              },
              setMcpServers: async (servers): Promise<McpSetServersResult> => {
                timeline.push(`setMcpServers:${Object.keys(servers).sort().join(",")}`);
                seenSetMcpCalls.push(servers);
                return { added: Object.keys(servers), errors: {}, removed: [] };
              },
            },
          );
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const observer = observe(session.events);
      await runTurn(session, "Hello");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(seenOptions[0]?.mcpServers).toBeUndefined();
      expect(seenSetMcpCalls).toHaveLength(1);
      expect(Object.keys(seenSetMcpCalls[0]!).sort()).toEqual(["opensteer", "opensteer-local"]);
      expect(timeline).toEqual([
        "initResult",
        "setMcpServers:opensteer,opensteer-local",
        "prompt:true",
      ]);
      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
    });

    it("retries setMcpServers once on timeout, then falls back to built-in servers only with a notice", async () => {
      const attempts: string[][] = [];
      const sdk: ClaudeAgentSdk = {
        twoPhaseMcpRegistration: true,
        query: ({ options, prompt }) => {
          const id = providerSessionIdOf(options);
          return generatedHandle(
            async function* () {
              const iter = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
              await iter.next();
              yield initFrame(id);
              yield successFrame(id, "Completed with built-in MCPs.");
            },
            {
              initializationResult: async () => ({}),
              setMcpServers: async (servers): Promise<McpSetServersResult> => {
                const names = Object.keys(servers).sort();
                attempts.push(names);
                if (names.includes("slow-user-mcp")) {
                  // Hang past the short test timeout to trigger retry + fallback.
                  return await new Promise<McpSetServersResult>(() => {});
                }
                return { added: names, errors: {}, removed: [] };
              },
            },
          );
        },
      };

      const { adapter, logs, session } = await openHarness(sdk, {
        dependencies: {
          extraMcpServers: {
            "slow-user-mcp": { command: "slow-mcp", type: "stdio" },
          },
          initializeTimeoutMs: 500,
          setMcpServersTimeoutMs: 40,
        },
      });
      const observer = observe(session.events);
      await runTurn(session, "Work around slow MCP");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(attempts).toEqual([
        ["opensteer", "opensteer-local", "slow-user-mcp"],
        ["opensteer", "opensteer-local", "slow-user-mcp"],
        ["opensteer", "opensteer-local"],
      ]);
      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
      const messages = observer.events
        .filter((e) => e.type === "assistant.message")
        .map((e) => e.data);
      expect(
        messages.some(
          (m) =>
            m.phase === "commentary" &&
            m.content[0]?.type === "text" &&
            m.content[0].text.includes("slow-user-mcp") &&
            m.content[0].text.includes("built-in tools"),
        ),
      ).toBe(true);
      expect(
        messages.some(
          (m) =>
            m.content[0]?.type === "text" && m.content[0].text === "Completed with built-in MCPs.",
        ),
      ).toBe(true);
      expect(logs.some((entry) => entry.message === "claude.mcp_fallback_builtin_only")).toBe(true);
    });

    it("emits a notice and continues when setMcpServers reports partial server errors", async () => {
      const sdk: ClaudeAgentSdk = {
        twoPhaseMcpRegistration: true,
        query: ({ options, prompt }) => {
          const id = providerSessionIdOf(options);
          return generatedHandle(
            async function* () {
              const iter = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
              await iter.next();
              yield initFrame(id);
              yield successFrame(id, "Continued anyway.");
            },
            {
              initializationResult: async () => ({}),
              setMcpServers: async (servers) => ({
                added: Object.keys(servers),
                errors: { "broken-external": "connection refused" },
                removed: [],
              }),
            },
          );
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const observer = observe(session.events);
      await runTurn(session, "Continue");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
      const commentary = observer.events.find(
        (e) => e.type === "assistant.message" && e.data.phase === "commentary",
      );
      expect(commentary?.type === "assistant.message" && commentary.data.content[0]).toMatchObject({
        text: expect.stringContaining("broken-external"),
      });
    });
  });

  describe("Opensteer's own tools", () => {
    const refusing = (refusals: number) => {
      const received: SDKUserMessage[] = [];
      let processes = 0;
      let connection = "connected";
      const sdk: ClaudeAgentSdk = {
        twoPhaseMcpRegistration: true,
        query: ({ options, prompt }) => {
          const id = providerSessionIdOf(options);
          const refused = processes++ < refusals;
          connection = refused ? "failed" : "connected";
          return generatedHandle(
            async function* () {
              for await (const message of prompt as AsyncIterable<SDKUserMessage>) {
                received.push(message);
                yield initFrame(id, {
                  mcp_servers: [
                    {
                      name: "opensteer",
                      source: "dynamic",
                      status: refused ? "failed" : "connected",
                    },
                  ],
                });
                yield successFrame(id, "Done.");
              }
            },
            {
              initializationResult: async () => ({}),
              mcpServerStatus: async () => [{ name: "opensteer", status: connection }],
              setMcpServers: async (servers) => ({
                added: Object.keys(servers),
                errors: refused ? { opensteer: "HTTP 503" } : {},
                removed: [],
              }),
            },
          );
        },
      };
      return {
        sdk,
        received,
        processes: () => processes,
        lose: (status: string) => {
          connection = status;
        },
      };
    };
    const notices = (observer: ReturnType<typeof observe>) =>
      observer.events.flatMap((event) =>
        event.type === "assistant.message" && event.data.phase === "commentary"
          ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
          : [],
      );

    it("tries once more, and says nothing when that reaches them", async () => {
      const claude = refusing(1);
      const { adapter, session } = await openHarness(claude.sdk);
      const observer = observe(session.events);
      await runTurn(session, "Ask me something");
      await session.stop();
      await observer.done;
      await adapter.close();
      expect(claude.processes()).toBe(2);
      expect(claude.received).toHaveLength(1);
      expect(JSON.stringify(claude.received)).not.toContain("could not be reached");
      expect(notices(observer)).toEqual([]);
    });

    it.each(["failed", "pending"])(
      "starts afresh for the next message when a waiting Claude lost them (%s)",
      async (status) => {
        const claude = refusing(0);
        const { adapter, context, session } = await openHarness(claude.sdk);
        const observer = observe(session.events);
        const next = async (words: string) => {
          expect(await session.releaseForReuse?.()).toBe(true);
          session.rebind?.(context);
          await runTurn(session, words);
        };
        await runTurn(session, "First");
        await next("Second");
        expect(claude.processes()).toBe(1);
        claude.lose(status);
        await next("Third");
        expect(claude.processes()).toBe(2);
        await next("Fourth");
        expect(claude.processes()).toBe(2);
        await session.stop();
        await observer.done;
        await adapter.close();
        expect(claude.received).toHaveLength(4);
        expect(notices(observer)).toEqual([]);
      },
    );

    it("tells the person and the agent once they stay away, and the next message starts afresh", async () => {
      const claude = refusing(2);
      const { adapter, session } = await openHarness(claude.sdk);
      const observer = observe(session.events);
      await runTurn(session, "Ask me something");
      expect(notices(observer)).toEqual([
        expect.stringContaining("Opensteer could not give this agent its tools"),
      ]);
      const [own, ...rest] = claude.received[0]!.message.content as { readonly text: string }[];
      expect(own!.text).toContain("could not be reached for this message");
      expect(JSON.stringify(rest)).toContain("Ask me something");
      await runTurn(session, "And now?");
      expect(claude.processes()).toBe(3);
      expect(JSON.stringify(claude.received[1])).not.toContain(
        "could not be reached for this message",
      );
      expect(notices(observer)).toHaveLength(1);
      await session.stop();
      await observer.done;
      await adapter.close();
      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
    });
  });

  describe("4. Resume rewind, cut turns, binary realpath & transcript invalidation", () => {
    it.each([
      ["run-recovery", true],
      [usageLimitContinuationCause, true],
      ["assignment-result", false],
      // A person's own message after Stop is a new message, whatever the history ends on.
      [null, false],
    ])(
      "goes back before an interruption only for a continuation (%s)",
      async (cause, continues) => {
        const reference = randomUUID();
        const seenOptions: Options[] = [];
        const history: SessionMessage[] = [
          {
            type: "user",
            uuid: "u1",
            session_id: reference,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: { role: "user", content: "Run tests" },
          },
          {
            type: "assistant",
            uuid: "a1",
            session_id: reference,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [
                { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
              ],
            },
          },
          {
            type: "user",
            uuid: "stub-tool-result",
            session_id: reference,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "t1",
                  is_error: true,
                  content: "The user doesn't want to proceed with this tool use.",
                },
              ],
            },
          },
          {
            type: "user",
            uuid: "stub-interrupt",
            session_id: reference,
            parent_tool_use_id: null,
            parent_agent_id: null,
            message: {
              role: "user",
              content: [{ type: "text", text: "[Request interrupted by user for tool use]" }],
            },
          },
        ];

        expect(claudeResumeSessionAt(history)).toBe("a1");

        const sdk: ClaudeAgentSdk = {
          getSessionMessages: async () => history,
          query: ({ options }) => {
            seenOptions.push(options);
            return scriptedHandle([
              initFrame(reference),
              successFrame(reference, "Resumed cleanly."),
            ]);
          },
        };

        const { adapter, session } = await openHarness(sdk, { resumeReference: reference });
        const observer = observe(session.events);
        await runTurn(
          session,
          "Continue",
          cause === null ? {} : { author: { cause, kind: "platform" }, kind: "continuation" },
        );
        await session.stop();
        await observer.done;
        await adapter.close();

        expect(seenOptions[0]?.resume).toBe(reference);
        expect(seenOptions[0]?.resumeSessionAt).toBe(continues ? "a1" : undefined);
      },
    );

    it.each(["run-recovery", usageLimitContinuationCause])(
      "takes the first step after a cut turn on Opensteer's own note (%s)",
      async (cause) => {
        const reference = randomUUID();
        const firstSteps: string[] = [];
        const sdk: ClaudeAgentSdk = {
          getSessionMessages: async () => [
            {
              type: "user",
              uuid: "u1",
              session_id: reference,
              parent_tool_use_id: null,
              parent_agent_id: null,
              message: { role: "user", content: "Answer the mail" },
            },
          ],
          // As Claude Code 2.1.295 does: told to go on with a cut turn, it starts before it reads
          // what it is sent, and a command that was running when it was killed is not in its history.
          query: ({ options, prompt }) =>
            generatedHandle(async function* () {
              yield initFrame(reference);
              if (options.env?.CLAUDE_CODE_RESUME_INTERRUPTED_TURN) {
                firstSteps.push("Continue from where you left off.");
              } else {
                const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
                firstSteps.push(JSON.stringify((await input.next()).value?.message.content));
              }
              yield successFrame(reference, "Looked first.");
            }),
        };
        const { adapter, session } = await openHarness(sdk, { resumeReference: reference });
        const observer = observe(session.events);
        await runTurn(session, "Started, completion unknown: mail.send", {
          author: { cause, kind: "platform" },
          kind: "continuation",
        });
        await session.stop();
        await observer.done;
        await adapter.close();

        expect(firstSteps).toHaveLength(1);
        expect(firstSteps[0]).toContain("Started, completion unknown: mail.send");
      },
    );

    it("charges a Run only what comes on top of the count Claude Code takes up with the conversation", async () => {
      const claudeConfigDir = await makeTempDir("claude-count-");
      const reference = randomUUID();
      const count = (times: number) => ({
        "claude-sonnet-5-6": {
          inputTokens: times * 100,
          outputTokens: times * 10,
          cacheReadInputTokens: times * 1_000,
          cacheCreationInputTokens: times * 50,
          costUSD: times / 10,
        },
      });
      // Claude Code 2.1.295 writes its running count when it exits and goes on from it when resumed.
      const left = (times: number) =>
        JSON.stringify({ type: "cost-state", totalCostUSD: times / 10, modelUsage: count(times) });
      const projectDir = join(claudeConfigDir, "projects", "test-proj");
      await mkdir(projectDir, { recursive: true });
      await writeFile(
        join(projectDir, `${reference}.jsonl`),
        [
          left(3),
          left(7),
          JSON.stringify({ type: "last-prompt", text: "x".repeat(20_000) }),
          // An agent may write about such a line, and a killed process may leave half of one.
          JSON.stringify({ type: "assistant", message: { input: { type: "cost-state" } } }),
          `${left(9).slice(0, 60)}\n`,
        ].join("\n"),
      );
      const sdk: ClaudeAgentSdk = {
        query: () =>
          scriptedHandle([
            initFrame(reference),
            successFrame(reference, "Done.", { total_cost_usd: 0.8, modelUsage: count(8) }),
          ]),
      };
      const { adapter, session } = await openHarness(sdk, {
        claudeConfigDir,
        resumeReference: reference,
      });
      const observer = observe(session.events);
      await runTurn(session, "One more thing");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(
        observer.events.filter((event) => event.type === "run.usage").map(({ data }) => data),
      ).toEqual([
        {
          cacheWriteTokens: 50,
          cachedInputTokens: 1_000,
          costUsd: expect.closeTo(0.1, 6),
          inputTokens: 100,
          outputTokens: 10,
        },
      ]);
    });

    it("invalidates a warm session when the executable symlink realpath changes on disk", async () => {
      const binDir = await makeTempDir("claude-bin-");
      const binV1 = join(binDir, "claude-v1");
      const binV2 = join(binDir, "claude-v2");
      const activeLink = join(binDir, "claude");
      await writeFile(binV1, "#!/bin/sh\necho v1\n");
      await writeFile(binV2, "#!/bin/sh\necho v2\n");
      await chmod(binV1, 0o755);
      await chmod(binV2, 0o755);
      await symlink(binV1, activeLink);

      let queryCount = 0;
      const sdk: ClaudeAgentSdk = {
        query: ({ options, prompt }) => {
          queryCount += 1;
          const id = providerSessionIdOf(options);
          return generatedHandle(async function* () {
            yield initFrame(id);
            for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
              if (msg.shouldQuery !== false) yield successFrame(id, `Query ${queryCount}`);
            }
          });
        },
      };

      const { adapter, context, session } = await openHarness(sdk, {
        dependencies: { executable: activeLink },
      });
      const observer = observe(session.events);
      await runTurn(session, "Turn 1");
      expect(await session.releaseForReuse?.()).toBe(true);
      expect(queryCount).toBe(1);

      // Swap symlink to upgraded binary on disk.
      await unlink(activeLink);
      await symlink(binV2, activeLink);

      expect(await session.releaseForReuse?.()).toBe(false);
      session.rebind?.(context);
      await runTurn(session, "Turn 2");
      expect(queryCount).toBe(2);

      await session.stop();
      await observer.done;
      await adapter.close();
    });

    it("invalidates a warm session when external messages are appended to the session transcript", async () => {
      const claudeConfigDir = await makeTempDir("claude-transcript-");
      let queryCount = 0;
      const sdk: ClaudeAgentSdk = {
        query: ({ options, prompt }) => {
          queryCount += 1;
          const id = providerSessionIdOf(options);
          return generatedHandle(async function* () {
            yield initFrame(id);
            for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
              if (msg.shouldQuery !== false) {
                yield asMessage({
                  type: "assistant",
                  uuid: `assistant-q${queryCount}`,
                  parent_tool_use_id: null,
                  session_id: id,
                  message: {
                    id: `msg-${queryCount}`,
                    role: "assistant",
                    content: [{ type: "text", text: `Reply ${queryCount}` }],
                  },
                });
                yield successFrame(id, `Reply ${queryCount}`);
              }
            }
          });
        },
      };

      const { adapter, context, session } = await openHarness(sdk, { claudeConfigDir });
      const observer = observe(session.events);
      await runTurn(session, "Turn 1");
      expect(queryCount).toBe(1);

      // Write an on-disk transcript showing assistant-q1 followed by an external user message.
      const projectDir = join(claudeConfigDir, "projects", "test-proj");
      await mkdir(projectDir, { recursive: true });
      const transcriptLines = [
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-q1",
          message: { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
        }),
        JSON.stringify({
          type: "user",
          uuid: "external-cli-turn",
          message: { role: "user", content: "External message from terminal" },
        }),
      ];
      expect(claudeTranscriptHasUnseenMessages(transcriptLines, new Set(["assistant-q1"]))).toBe(
        true,
      );
      await writeFile(
        join(projectDir, `${session.providerSessionReference}.jsonl`),
        `${transcriptLines.join("\n")}\n`,
      );

      session.rebind?.(context);
      await runTurn(session, "Turn 2");
      expect(queryCount).toBe(2);

      await session.stop();
      await observer.done;
      await adapter.close();
    });
  });

  describe("The person's own instructions", () => {
    it.each(["isolated", "ambient"] as const)(
      "reach an account with a folder of its own, and leave its files alone (%s)",
      async (providerStateKind) => {
        const home = await makeTempDir("claude-person-");
        const claudeConfigDir = await makeTempDir("claude-account-");
        await mkdir(join(home, ".claude", "rules"), { recursive: true });
        await writeFile(join(home, ".claude", "rules", "dog.md"), "The dog is called Biscuit.");
        const sdk: ClaudeAgentSdk = {
          query: ({ options }) => {
            const id = providerSessionIdOf(options);
            return scriptedHandle([initFrame(id), successFrame(id, "Hello.")]);
          },
        };
        const turn = async () => {
          const { adapter, session } = await openHarness(sdk, {
            claudeConfigDir,
            environment: { HOME: home },
            providerStateKind,
          });
          const observer = observe(session.events);
          await runTurn(session, "Hello");
          await session.stop();
          await observer.done;
          await adapter.close();
        };
        const own = () => readFile(join(claudeConfigDir, "CLAUDE.md"), "utf8").catch(() => null);
        const rule = () =>
          readFile(join(claudeConfigDir, "rules", "dog.md"), "utf8").catch(() => null);

        await turn();
        // The person's normal account reads `~/.claude` itself.
        const separate = providerStateKind === "isolated";
        expect(await own()).toBe(separate ? "@~/.claude/CLAUDE.md\n" : null);
        expect(await rule()).toBe(separate ? "The dog is called Biscuit." : null);

        await writeFile(join(claudeConfigDir, "CLAUDE.md"), "Written by the person.");
        await turn();
        expect(await own()).toBe("Written by the person.");
      },
    );
  });

  describe("5. Session ID adoption, benign post-terminal warm reuse, empty task-notification filter", () => {
    it("adopts a remapped session_id on init instead of killing the session", async () => {
      const remappedId = randomUUID();
      const seenResumes: (string | undefined)[] = [];
      let callIndex = 0;
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          callIndex += 1;
          seenResumes.push(options.resume);
          return scriptedHandle([
            initFrame(remappedId),
            successFrame(remappedId, `Adopted turn ${callIndex}`),
          ]);
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const initialId = session.providerSessionReference;
      expect(initialId).not.toBe(remappedId);
      const observer = observe(session.events);

      await runTurn(session, "First");
      expect(session.providerSessionReference).toBe(remappedId);
      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);

      // Second turn starts a new query (first scripted query ended) using the adopted session_id.
      await runTurn(session, "Second");
      expect(seenResumes).toEqual([undefined, remappedId]);

      await session.stop();
      await observer.done;
      await adapter.close();
    });

    it("preserves warm reuse across benign post-terminal frames (rate_limit_event, status, files_persisted)", async () => {
      let queryCount = 0;
      let emitBenign!: () => void;
      const benignGate = new Promise<void>((resolve) => {
        emitBenign = resolve;
      });
      let benignDone = false;

      const sdk: ClaudeAgentSdk = {
        query: ({ options, prompt }) => {
          queryCount += 1;
          const id = providerSessionIdOf(options);
          return generatedHandle(async function* () {
            const iter = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
            const first = (await iter.next()).value as SDKUserMessage;
            yield initFrame(id);
            yield successFrame(id, "Turn 1", {
              user_message_uuids: first.uuid ? [first.uuid] : [],
            });
            await benignGate;
            yield asMessage({
              type: "rate_limit_event",
              session_id: id,
              rate_limit_info: { status: "allowed", rateLimitType: "five_hour" },
              uuid: randomUUID(),
            });
            yield asMessage({
              type: "system",
              subtype: "status",
              status: null,
              session_id: id,
              uuid: randomUUID(),
            });
            yield asMessage({
              type: "system",
              subtype: "files_persisted",
              files: [],
              failed: [],
              processed_at: new Date().toISOString(),
              session_id: id,
              uuid: randomUUID(),
            });
            benignDone = true;
            const second = (await iter.next()).value as SDKUserMessage;
            yield initFrame(id);
            yield successFrame(id, "Turn 2", {
              user_message_uuids: second.uuid ? [second.uuid] : [],
            });
          });
        },
      };

      const { adapter, context, session } = await openHarness(sdk);
      const observer = observe(session.events);
      await runTurn(session, "First");
      emitBenign();
      await vi.waitFor(() => expect(benignDone).toBe(true));
      await Promise.resolve();

      expect(session.usable).toBe(true);
      expect(await session.releaseForReuse?.()).toBe(true);
      session.rebind?.(context);
      await runTurn(session, "Second");

      expect(queryCount).toBe(1);
      const texts = observer.events
        .filter((e) => e.type === "assistant.message")
        .map((e) => (e.data.content[0]?.type === "text" ? e.data.content[0].text : ""));
      expect(texts).toEqual(["Turn 1", "Turn 2"]);

      await session.stop();
      await observer.done;
      await adapter.close();
    });

    it("filters empty task-notification and foreign-promptUuid 0-turn results without ending the turn early", async () => {
      const sdk: ClaudeAgentSdk = {
        query: ({ options, prompt }) => {
          const id = providerSessionIdOf(options);
          return generatedHandle(async function* () {
            const iter = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
            const sent = (await iter.next()).value as SDKUserMessage;
            yield initFrame(id);
            // Stray 0-turn empty task-notification result.
            yield successFrame(id, "", {
              num_turns: 0,
              origin: { kind: "task-notification" },
            });
            // Stray 0-turn result echoing an unrelated prompt UUID.
            yield successFrame(id, "", {
              num_turns: 0,
              user_message_uuids: [randomUUID()],
            });
            // Actual turn reply matching the sent prompt UUID.
            yield successFrame(id, "Real answer.", {
              num_turns: 1,
              user_message_uuids: sent.uuid ? [sent.uuid] : [],
            });
          });
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const observer = observe(session.events);
      await runTurn(session, "Answer me");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
      const messages = observer.events
        .filter((e) => e.type === "assistant.message")
        .map((e) => (e.data.content[0]?.type === "text" ? e.data.content[0].text : ""));
      expect(messages).toEqual(["Real answer."]);
    });
  });

  describe("6. Root refusal, bypassPermissions downgrade, dialogs/elicitations, SIGKILL teardown", () => {
    it("detects root/sudo --dangerously-skip-permissions refusal from flushed stderr with actionable guidance", async () => {
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) =>
          failingHandle(async () => {
            const child = options.spawnClaudeCodeProcess!({
              args: [
                "-e",
                `process.stderr.write(${JSON.stringify(`${CLAUDE_ROOT_REFUSAL_TEXT}\n`)}); process.exit(1);`,
              ],
              command: process.execPath,
              env: { PATH: process.env.PATH ?? "" },
              signal: new AbortController().signal,
            });
            await new Promise<void>((resolve) => child.once("exit", () => resolve()));
            throw new Error("Claude Code exited with code 1");
          }),
      };

      const { adapter, session } = await openHarness(sdk, { accessMode: "full-access" });
      const observer = observe(session.events);
      await runTurn(session, "Run as root");
      const failed = await observer.waitFor("run.failed");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(failed.data.retryable).toBe(false);
      expect(failed.data.message).toContain("root/sudo");
      expect(failed.data.message).toContain("Supervised");
    });

    it.each([
      { disabled: {}, mode: "auto", says: "runs in Auto" },
      {
        disabled: { disableAutoMode: "disable" },
        mode: "default",
        says: "asks before each action",
      },
    ])("runs Full access as $mode when settings disable it", async ({ disabled, mode, says }) => {
      const configDir = await makeTempDir("claude-bypass-disabled-");
      await writeFile(
        join(configDir, "settings.json"),
        JSON.stringify({
          permissions: { disableBypassPermissionsMode: "disable", ...disabled },
        }),
      );
      const seenModes: Array<{ mode: unknown; allowSkip: unknown }> = [];
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          seenModes.push({
            mode: options.permissionMode,
            allowSkip: options.allowDangerouslySkipPermissions,
          });
          const id = providerSessionIdOf(options);
          return scriptedHandle([
            initFrame(id, { permissionMode: options.permissionMode }),
            successFrame(id, "Done."),
          ]);
        },
      };

      const { adapter, session } = await openHarness(sdk, {
        accessMode: "full-access",
        claudeConfigDir: configDir,
      });
      const observer = observe(session.events);
      await runTurn(session, "Do work");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(seenModes).toEqual([{ mode, allowSkip: undefined }]);
      const notices = observer.events.filter(
        (e) => e.type === "assistant.message" && e.data.phase === "commentary",
      );
      expect(notices).toHaveLength(1);
      expect(
        notices[0]?.type === "assistant.message" &&
          notices[0].data.content[0]?.type === "text" &&
          notices[0].data.content[0].text,
      ).toContain(says);
    });

    it("retries in Auto when startup refuses bypassPermissions", async () => {
      const seenModes: (string | undefined)[] = [];
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          seenModes.push(options.permissionMode);
          const id = providerSessionIdOf(options);
          if (options.permissionMode === "bypassPermissions") {
            return failingHandle(async () => {
              options.stderr?.(
                "Error: bypassPermissions mode is disabled by organization policy\n",
              );
              throw new Error("Claude Code exited with code 1");
            });
          }
          return scriptedHandle([
            initFrame(id, { permissionMode: "auto" }),
            successFrame(id, "Recovered."),
          ]);
        },
      };

      const { adapter, session } = await openHarness(sdk, { accessMode: "full-access" });
      const observer = observe(session.events);
      await runTurn(session, "Do work");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(seenModes).toEqual(["bypassPermissions", "auto"]);
      expect(observer.events.some((e) => e.type === "run.failed")).toBe(false);
      const texts = observer.events
        .filter((e) => e.type === "assistant.message")
        .map((e) => (e.data.content[0]?.type === "text" ? e.data.content[0].text : ""));
      expect(texts.some((t) => t.includes("turn Full access off"))).toBe(true);
      expect(texts).toContain("Recovered.");
    });

    it("wires onUserDialog (resume_return) and onElicitation (form & choice) through Opensteer requests", async () => {
      let dialogResult: unknown;
      let unknownDialogResult: unknown;
      let formResult: unknown;
      let choiceResult1: unknown;
      let choiceResult2: unknown;

      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          const id = providerSessionIdOf(options);
          return generatedHandle(async function* () {
            expect(options.supportedDialogKinds).toEqual(["resume_return"]);
            yield initFrame(id);

            unknownDialogResult = await options.onUserDialog!(
              { dialogKind: "unknown_future_dialog", payload: {} },
              { requestId: "dlg-unknown", signal: new AbortController().signal },
            );

            dialogResult = await options.onUserDialog!(
              {
                dialogKind: "resume_return",
                payload: { estimatedTokens: 120_000, sessionAgeMinutes: 90 },
              },
              { requestId: "dlg-1", signal: new AbortController().signal },
            );

            formResult = await options.onElicitation!(
              {
                message: "Configure deployment",
                mode: "form",
                requestedSchema: {
                  properties: {
                    note: { title: "Note", type: "string" },
                    weight: { title: "Weight", type: "number" },
                    confirm: { title: "Proceed?", type: "boolean" },
                    retries: { title: "Retries", type: "integer" },
                    target: { enum: ["staging", "prod"], title: "Target", type: "string" },
                  },
                  required: ["confirm", "retries", "target"],
                  type: "object",
                },
                serverName: "deploy-mcp",
              },
              { requestId: "elicit-form", signal: new AbortController().signal },
            );

            // Empty-schema confirmation with "allow-run" remembers for the session.
            choiceResult1 = await options.onElicitation!(
              {
                message: "Allow deploy-mcp to push tag?",
                mode: "form",
                requestedSchema: { properties: {}, type: "object" },
                serverName: "deploy-mcp",
              },
              { requestId: "elicit-choice-1", signal: new AbortController().signal },
            );
            choiceResult2 = await options.onElicitation!(
              {
                message: "Allow deploy-mcp to push tag?",
                mode: "form",
                requestedSchema: { properties: {}, type: "object" },
                serverName: "deploy-mcp",
              },
              { requestId: "elicit-choice-2", signal: new AbortController().signal },
            );

            yield successFrame(id, "All dialogs handled.");
          });
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const openedIds: string[] = [];
      const optional: string[] = [];
      const observing = (async () => {
        for await (const event of session.events) {
          if (event.type !== "request.opened") continue;
          const req = event.data.request;
          openedIds.push(req.callId);
          if (req.presentation.kind === "form")
            optional.push(
              ...req.presentation.fields.flatMap((field) =>
                field.required === false ? [field.id] : [],
              ),
            );
          if (req.callId === "user-dialog:dlg-1") {
            await session.resolveRequest(req.id, {
              answers: { question_1: ["Compact and continue"] },
              kind: "form",
            });
          } else if (req.callId === "mcp-elicitation:elicit-form") {
            await session.resolveRequest(req.id, {
              answers: { confirm: ["true"], retries: ["3"], target: ["staging"] },
              kind: "form",
            });
          } else if (req.callId === "mcp-elicitation:elicit-choice-1") {
            await session.resolveRequest(req.id, {
              kind: "choice",
              optionId: "allow-run",
            });
          }
        }
      })();

      await runTurn(session, "Deploy");
      await session.stop();
      await observing;
      await adapter.close();

      expect(unknownDialogResult).toEqual({ behavior: "cancelled" });
      expect(dialogResult).toEqual({ behavior: "completed", result: "compact" });
      // Left empty, an optional answer is left out, so the server uses its own default.
      expect(optional).toEqual(["note", "weight"]);
      expect(formResult).toEqual({
        action: "accept",
        content: { confirm: true, retries: 3, target: "staging" },
      });
      expect(choiceResult1).toEqual({ action: "accept", content: {} });
      expect(choiceResult2).toEqual({ action: "accept", content: {} });
      // Second identical confirmation was answered from session memory without prompting again.
      expect(openedIds).toEqual([
        "user-dialog:dlg-1",
        "mcp-elicitation:elicit-form",
        "mcp-elicitation:elicit-choice-1",
      ]);
    });

    it("awaits child exit and escalates to SIGKILL fallback on teardown if a child ignores close()", async () => {
      let childExited = false;
      const sdk: ClaudeAgentSdk = {
        query: ({ options }) =>
          generatedHandle(async function* () {
            const id = providerSessionIdOf(options);
            const child = options.spawnClaudeCodeProcess!({
              // Ignore SIGTERM so only SIGKILL terminates this process!
              args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
              command: process.execPath,
              env: { PATH: process.env.PATH ?? "" },
              signal: new AbortController().signal,
            });
            child.once("exit", () => {
              childExited = true;
            });
            yield initFrame(id);
            yield successFrame(id, "Done while child lingers.");
            // Hold generator open until closed, without calling child.kill() in close().
            await new Promise<void>(() => {});
          }),
      };

      const { adapter, session } = await openHarness(sdk, {
        dependencies: { closeTimeoutMs: 80 },
      });
      const observer = observe(session.events);
      await runTurn(session, "Start lingering process");
      expect(childExited).toBe(false);

      await session.stop();
      await observer.done;
      await adapter.close();

      expect(childExited).toBe(true);
    });
  });

  describe("7. Task list isolation, warning suppression, [ede_diagnostic] stripping & gateway cooldown parsing", () => {
    it("scopes CLAUDE_CODE_TASK_LIST_ID to threadId unless overridden, and suppresses CLAUDE_SDK_CAN_USE_TOOL_SHADOWED", async () => {
      const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];
      const emittedWarnings: unknown[] = [];
      const originalEmitWarning = process.emitWarning;
      process.emitWarning = ((...args: unknown[]) => {
        emittedWarnings.push(args);
      }) as typeof process.emitWarning;

      try {
        const sdk: ClaudeAgentSdk = {
          query: ({ options }) => {
            seenEnvs.push(options.env);
            // Simulate SDK emitting both the shadowed warning (suppressed) and an unrelated warning (preserved).
            process.emitWarning("canUseTool shadowed", {
              code: "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED",
            });
            process.emitWarning("other warning", { code: "OTHER_WARNING" });
            const id = providerSessionIdOf(options);
            return scriptedHandle([initFrame(id), successFrame(id, "Ok.")]);
          },
        };

        const first = await openHarness(sdk);
        await runTurn(first.session, "Default task list");
        await first.session.stop();
        await first.adapter.close();

        const second = await openHarness(sdk, {
          environment: { CLAUDE_CODE_TASK_LIST_ID: "custom-list-id" },
        });
        await runTurn(second.session, "Explicit task list");
        await second.session.stop();
        await second.adapter.close();

        expect(seenEnvs[0]?.CLAUDE_CODE_TASK_LIST_ID).toBe(first.context.threadId);
        expect(seenEnvs[1]?.CLAUDE_CODE_TASK_LIST_ID).toBe("custom-list-id");
        expect(
          emittedWarnings.some(
            (args) =>
              Array.isArray(args) &&
              typeof args[1] === "object" &&
              args[1] !== null &&
              Reflect.get(args[1], "code") === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED",
          ),
        ).toBe(false);
        expect(
          emittedWarnings.some(
            (args) =>
              Array.isArray(args) &&
              typeof args[1] === "object" &&
              args[1] !== null &&
              Reflect.get(args[1], "code") === "OTHER_WARNING",
          ),
        ).toBe(true);
      } finally {
        process.emitWarning = originalEmitWarning;
      }

      // Direct unit check of warning suppressor restoration.
      expect(withoutClaudeCanUseToolShadowedWarning(() => 42)).toBe(42);
    });

    it("strips [ede_diagnostic] noise from result errors", async () => {
      expect(
        stripEdeDiagnostics([
          "[ede_diagnostic] internal state dump",
          "Actual user-facing error",
          "[ede_diagnostic] trailing debug",
        ]),
      ).toEqual(["Actual user-facing error"]);

      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          const id = providerSessionIdOf(options);
          return scriptedHandle([
            initFrame(id),
            errorResultFrame(id, [
              "[ede_diagnostic] secret internal trace",
              "Upstream gateway timed out",
            ]),
          ]);
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const observer = observe(session.events);
      await runTurn(session, "Fail cleanly");
      const failed = await observer.waitFor("run.failed");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(failed.data.message).toContain("Upstream gateway timed out");
      expect(failed.data.message).not.toContain("[ede_diagnostic]");
    });

    it("parses gateway 503-wrapping-429 and 429 cooldown reset timestamps into usage_limit with usageLimitResetAt", async () => {
      const fixedNow = Date.parse("2026-12-19T17:00:00.000Z");
      expect(
        parseGatewayCooldownResetAt(
          'API Error: 503 [gateway] [429]: {"type":"error","error":{"type":"rate_limit_error","message":"limit"}} (reset after 1h 2m 3s)',
          503,
          fixedNow,
        ),
      ).toEqual({
        resetAt: "2026-12-19T18:02:03.000Z",
        wrapped429: true,
      });

      expect(
        parseGatewayCooldownResetAt(
          "API Error: Request rejected (429) \u00B7 All credentials for model claude-sonnet-4-6 are cooling down via provider anthropic (reset after 15m 30s)",
          429,
          fixedNow,
        ),
      ).toEqual({
        resetAt: "2026-12-19T17:15:30.000Z",
        wrapped429: false,
      });

      const sdk: ClaudeAgentSdk = {
        query: ({ options }) => {
          const id = providerSessionIdOf(options);
          return scriptedHandle([
            initFrame(id),
            successFrame(
              id,
              "API Error: Request rejected (429) \u00B7 All credentials for model claude-sonnet-4-6 are cooling down (reset after 10m 0s)",
              { api_error_status: 429, is_error: true, terminal_reason: "api_error" },
            ),
          ]);
        },
      };

      const { adapter, session } = await openHarness(sdk);
      const observer = observe(session.events);
      await runTurn(session, "Hit gateway cooldown");
      const failed = await observer.waitFor("run.failed");
      await session.stop();
      await observer.done;
      await adapter.close();

      expect(failed.data.code).toBe(harnessUsageLimitFailureCode);
      expect(failed.data.retryable).toBe(true);
      expect(failed.data.usageLimitResetAt).toBeDefined();
      expect(Date.parse(failed.data.usageLimitResetAt!)).toBeGreaterThan(Date.now());
    });
  });
});
