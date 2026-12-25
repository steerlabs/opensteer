import { RequestError } from "@agentclientprotocol/sdk";
import {
  ModelSelectionSchema,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  type HarnessInstanceId,
} from "@opensteer/core";
import type { HarnessSessionContext } from "@opensteer/harness";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentHooks, agentPolicy, integrationFromExecutable } from "./compatibility.js";
import { copilotUpdates, isCopilotLostSessionError } from "./copilot.js";
import { AcpAgentDriver } from "./driver.js";
import {
  extractFxSubagentUpdate,
  fxReplyFailure,
  fxSessionMetadata,
  fxSubagentOutcome,
  fxToolCallWasCancelled,
} from "./fx.js";
import { classifyKimiTurnFailure, kimiOutcome } from "./kimi.js";
import { KiroSession, kiroClientMetadata } from "./kiro.js";
import { configureAgent } from "./models.js";
import { devinClientMetadata } from "./registry-extensions.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeContext(
  dir: string,
  overrides: Partial<HarnessSessionContext> = {},
): HarnessSessionContext {
  return {
    accessMode: "approval-required",
    agentTools: {
      instructions: "test",
      skills: [],
      token: "tok",
      tools: [],
      toolsRevision: "1",
      url: "http://127.0.0.1:4321/mcp",
    },
    commandEnvironment: {},
    environment: { PATH: process.env.PATH ?? "" },
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance") as HarnessInstanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "Local",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "other",
      options: { effort: "high" },
      providerId: "kiro",
    }),
    personalContext: true,
    personLineage: true,
    platformGuide: "guide",
    providerState: {
      continuationKey: "store-1",
      kind: "isolated",
      privateStateRoot: dir,
      providerHomeDirectory: dir,
      store: { directory: dir, id: "store-1" },
    },
    signal: AbortSignal.timeout(10_000),
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: dir,
    workspacePath: dir,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [dir],
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("ACP agent hooks parity (Kiro, Devin, fx, Copilot, Kimi, acp-local)", () => {
  describe("Kiro", () => {
    it("strips [STEERING steer-...] markers safely across arbitrary chunk boundaries and flushes unrelated trailing brackets", () => {
      const kiro = new KiroSession();
      const emit = (text: string, sessionId = "s1") =>
        kiro.normalize(
          { content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" },
          sessionId,
        );

      // Single-chunk marker
      expect(emit("Hello   [STEERING steer-abc] world")).toEqual([
        { kind: "assistant", text: "Hello world" },
      ]);

      // Split prefix + split interior across 4 chunks
      const out = [
        ...emit("Alpha [STEER"),
        ...emit("ING steer-12"),
        ...emit("34 still inside"),
        ...emit("] Beta"),
      ]
        .filter((e) => e.kind === "assistant")
        .map((e) => e.text)
        .join("");
      expect(out).toBe("Alpha  Beta");

      // Unrelated brackets are preserved; trailing '[' flushes on non-text update
      expect(emit("items: [1, 2]")).toEqual([{ kind: "assistant", text: "items: [1, 2]" }]);
      expect(emit("arr[")).toEqual([{ kind: "assistant", text: "arr" }]);
      expect(
        kiro.normalize(
          { sessionUpdate: "tool_call", status: "in_progress", title: "Read", toolCallId: "t1" },
          "s1",
        ),
      ).toEqual([
        { kind: "assistant", text: "[" },
        {
          kind: "tool",
          toolCall: { id: "t1", status: "in_progress", title: "Read" },
        },
      ]);
    });

    it("filters internal fetch_cloud_config tool calls across start, updates, and completion", () => {
      const kiro = new KiroSession();
      expect(
        kiro.normalize(
          {
            _meta: { kiro: { toolId: "fetch_cloud_config" } },
            sessionUpdate: "tool_call",
            status: "in_progress",
            title: "Cloud config",
            toolCallId: "cc-1",
          },
          "s1",
        ),
      ).toEqual([]);
      expect(
        kiro.normalize(
          {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "cc-1",
          },
          "s1",
        ),
      ).toEqual([]);
      expect(
        kiro.normalize(
          {
            sessionUpdate: "tool_call_update",
            status: "completed",
            toolCallId: "cc-1",
          },
          "s1",
        ),
      ).toEqual([]);
      // Normal tool calls still pass through
      expect(
        kiro.normalize(
          {
            sessionUpdate: "tool_call",
            status: "in_progress",
            title: "Read file",
            toolCallId: "t-normal",
          },
          "s1",
        ),
      ).toMatchObject([{ kind: "tool", toolCall: { id: "t-normal" } }]);
    });

    it("advertises kiro.hooks capability and treats effortLevel timeout as a soft warning instead of killing the session", async () => {
      const policy = agentPolicy("kiro");
      expect(policy.clientCapabilities.metadata).toEqual(kiroClientMetadata);
      expect(kiroClientMetadata).toEqual({ kiro: { hooks: { enabled: true, v2: true } } });

      const dir = await makeTempDir("kiro-soft-effort-");
      const kiro = new KiroSession();
      // Force fast timeout in unit test by stubbing forModel timeout.
      const originalForModel = kiro.forModel.bind(kiro);
      kiro.forModel = (model, initial, signal) => originalForModel(model, initial, signal, 25);

      const warnings: string[] = [];
      const calls: Array<[string, unknown]> = [];
      const client = {
        setConfigOption: async (_sid: string, opt: { id: string; value: unknown }) => {
          calls.push([opt.id, opt.value]);
          return [];
        },
      } as unknown as Parameters<typeof configureAgent>[1];

      await expect(
        configureAgent(
          "kiro",
          client,
          { configOptions: [], metadata: {}, sessionId: "s1" },
          makeContext(dir),
          AbortSignal.timeout(5_000),
          kiro,
          (msg) => warnings.push(msg),
        ),
      ).resolves.toBeUndefined();

      expect(calls).toEqual([
        ["autopilot", "off"],
        ["model", "other"],
      ]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("reasoning effort");
    });
  });

  describe("Devin", () => {
    it("advertises clientCapabilities.metadata and terminal: true", () => {
      const policy = agentPolicy("devin");
      expect(policy.clientCapabilities.terminal).toBe(true);
      expect(policy.clientCapabilities.metadata).toEqual(devinClientMetadata);
      expect(devinClientMetadata).toEqual({
        "cognition.ai/messageGrouping": true,
        "cognition.ai/subagentSupport": true,
      });
    });
  });

  describe("fx", () => {
    it("sets profileMcpServers: true, handles action: message, parses fxSubagentOutcome errors & truncation, and detects cancelled tool calls", () => {
      const hooks = agentHooks("fx");
      expect(
        hooks.sessionMetadata?.(
          { agentCapabilities: {}, authMethods: [], metadata: {}, protocolVersion: 1 },
          [],
          {} as HarnessSessionContext,
        ),
      ).toEqual(fxSessionMetadata);
      expect(fxSessionMetadata).toEqual({ fx: { profileMcpServers: true } });

      // fxSubagentOutcome full + truncated JSON recovery
      expect(fxSubagentOutcome('{"ok":false,"result":"Tool failed"}')).toEqual({
        ok: false,
        result: "Tool failed",
      });
      expect(fxSubagentOutcome('{"ok":true,"result":"partial out\\u00')).toEqual({
        ok: true,
        result: "partial out…",
      });

      // action: "message" + ok:false turns completed status into failed
      expect(
        extractFxSubagentUpdate({
          content: [{ content: { text: '{"ok":false,"result":"Agent refused"}', type: "text" } }],
          id: "sub-msg-1",
          rawInput: {
            request: {
              action: "message",
              agent: "reviewer",
              message: "Check diff",
              model: "gpt-5",
            },
          },
          status: "completed",
        }),
      ).toEqual([
        {
          key: "sub-msg-1",
          kind: "subagent",
          model: "gpt-5",
          originCallId: "sub-msg-1",
          prompt: "Check diff",
          result: "Agent refused",
          state: "failed",
          title: "reviewer",
        },
      ]);

      // fxToolCallWasCancelled across all 3 forms
      expect(
        fxToolCallWasCancelled({
          content: [{ content: { text: "Cancelled.", type: "text" } }],
          id: "c1",
          status: "failed",
        }),
      ).toBe(true);
      expect(
        fxToolCallWasCancelled({
          content: [
            {
              content: {
                text: JSON.stringify({ error: { details: { error: "Cancelled" } } }),
                type: "text",
              },
            },
          ],
          id: "c2",
          status: "failed",
        }),
      ).toBe(true);
      expect(
        fxToolCallWasCancelled({
          id: "c3",
          meta: {
            command_result: {
              exit_code: null,
              signal: null,
              termination_indeterminate: true,
              timed_out: false,
            },
          },
          status: "completed",
        }),
      ).toBe(true);
      expect(
        fxToolCallWasCancelled({
          content: [{ content: { text: '{"error":"real failure"}', type: "text" } }],
          id: "c4",
          meta: {
            command_result: {
              exit_code: null,
              signal: null,
              termination_indeterminate: true,
              timed_out: false,
            },
          },
          status: "failed",
        }),
      ).toBe(false);
    });
  });

  describe("Copilot", () => {
    it("checks error.data.details in isCopilotLostSessionError and keys copilotUpdates state per sessionId", () => {
      const detailsError = new RequestError(-32603, "Internal error", {
        details: "session event delivery failed: session not found: abc",
      });
      expect(isCopilotLostSessionError(detailsError)).toBe(true);
      const classified = agentHooks("github-copilot-cli").classifyError(detailsError, {
        operation: "prompt",
        providerSessionReference: "abc",
        stderrTail: "",
      });
      expect(classified).toMatchObject({
        code: harnessSessionBrokenFailureCode,
        retryable: true,
      });

      // Per-session isolation within a single copilotUpdates() router
      const route = copilotUpdates();
      route(
        {
          event: {
            agentId: "a1",
            data: { toolCallId: "job-A" },
            sessionId: "sess-A",
            type: "subagent.started",
          },
          sessionUpdate: "github.com/copilot/sessionEvent",
        },
        "sess-A",
      );
      route(
        {
          event: {
            agentId: "a1",
            data: { deltaContent: "hello" },
            sessionId: "sess-A",
            type: "assistant.message_delta",
          },
          sessionUpdate: "github.com/copilot/sessionEvent",
        },
        "sess-A",
      );
      // Session B must NOT see session A's pending delta or child map!
      expect(
        route(
          { content: { text: "hello", type: "text" }, sessionUpdate: "agent_message_chunk" },
          "sess-B",
        ),
      ).toEqual([{ kind: "assistant", text: "hello" }]);
      // Session A still gets its child attribution intact!
      expect(
        route(
          { content: { text: "hello", type: "text" }, sessionUpdate: "agent_message_chunk" },
          "sess-A",
        ),
      ).toEqual([{ kind: "assistant", nodeKey: "job-A", text: "hello" }]);
    });
  });

  describe("Kimi", () => {
    it("honors KIMI_CODE_HOME, streams incrementally past 64 KiB, and classifies provider.connection_error", async () => {
      const dir = await makeTempDir("kimi-home-");
      const customKimiHome = join(dir, "custom-kimi");
      const sessionId = "kimi-sess-1";
      const wireDir = join(customKimiHome, "sessions", "ws-1", sessionId, "agents", "main");
      await mkdir(wireDir, { recursive: true });
      const wireFile = join(wireDir, "wire.jsonl");
      await writeFile(wireFile, "");

      const ctx = makeContext(dir, {
        environment: { KIMI_CODE_HOME: customKimiHome, PATH: process.env.PATH ?? "" },
        providerState: {
          continuationKey: "ambient-kimi",
          kind: "ambient",
          privateStateRoot: dir,
          providerHomeDirectory: undefined,
          store: { directory: dir, id: "ambient-kimi" },
        },
      });
      const check = await kimiOutcome({ context: ctx, providerSessionReference: sessionId });
      expect(check).toBeDefined();

      // Write >80 KiB of events with turn.ended at the start BEFORE a 70 KiB trailing event
      // so a naive 64 KiB tail reader would have missed turn.ended!
      const failedEvent = JSON.stringify({
        agentId: "main",
        error: { code: "provider.connection_error", message: "Upstream TCP reset" },
        reason: "failed",
        type: "turn.ended",
      });
      const hugePadding = JSON.stringify({
        agentId: "child",
        payload: "x".repeat(75 * 1_024),
        type: "debug.blob",
      });
      await appendFile(wireFile, `${failedEvent}\n${hugePadding}\n`);

      const outcome = await check!({ stopReason: "end_turn" }, { assistantText: "", reply: "" });
      expect(outcome?.error).toMatchObject({
        code: "harness_error",
        details: {
          failureClass: "transport_error",
          providerErrorCode: "provider.connection_error",
        },
        message: "Upstream TCP reset",
        retryable: true,
      });

      expect(
        classifyKimiTurnFailure({ code: "provider.connection_error", message: "reset" }),
      ).toMatchObject({
        code: "harness_error",
        retryable: true,
      });
    });
  });

  describe("acp-local executable basename matching", () => {
    it("matches known agent hooks by executable basename while keeping generic aliases generic", () => {
      expect(integrationFromExecutable("/opt/homebrew/bin/fx")).toBe("fx");
      expect(integrationFromExecutable("C:\\tools\\fx.exe")).toBe("fx");
      expect(integrationFromExecutable("/usr/local/bin/kiro-cli")).toBe("kiro");
      expect(integrationFromExecutable("/usr/local/bin/kiro")).toBe("kiro");
      expect(integrationFromExecutable("/usr/local/bin/kimi")).toBe("kimi-code");
      expect(integrationFromExecutable("/usr/local/bin/copilot")).toBe("github-copilot-cli");
      expect(integrationFromExecutable("/usr/local/bin/devin")).toBe("devin");
      expect(integrationFromExecutable("/usr/local/bin/droid")).toBe("factory-droid");
      expect(integrationFromExecutable(process.execPath)).toBe("generic");
      expect(integrationFromExecutable("/usr/local/bin/my-custom-acp")).toBe("generic");
    });

    it.skipIf(process.platform === "win32")(
      "applies Devin metadata and terminal capability automatically when acp-local points to a binary named devin",
      async () => {
        const dir = await makeTempDir("acp-local-devin-");
        const home = join(dir, "home");
        await mkdir(home);
        const capLog = join(dir, "caps.json");
        const devinBin = join(dir, "devin");
        await writeFile(
          devinBin,
          `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    writeFileSync(${JSON.stringify(capLog)}, JSON.stringify(msg.params));
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  }
  if (msg.method === "session/new") {
    return send({ id: msg.id, result: { sessionId: "devin-s1", configOptions: [] } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
          { mode: 0o755 },
        );
        // Registered alias is arbitrary ("custom-alias"), NOT "devin", yet executable basename is "devin"!
        await writeFile(
          join(dir, "custom-alias.json"),
          JSON.stringify({ args: [], env: {}, executable: devinBin }),
        );

        const driver = new AcpAgentDriver({ cache: dir, kind: "acp", localDirectory: dir });
        const ctx = makeContext(dir, {
          modelSelection: ModelSelectionSchema.parse({
            modelId: "default",
            options: {},
            providerId: "custom-alias",
          }),
          providerState: {
            continuationKey: "local-devin",
            kind: "isolated",
            privateStateRoot: dir,
            providerHomeDirectory: home,
            store: { directory: home, id: "local-devin" },
          },
        });
        const adapter = await driver.create({
          config: { agent: "custom-alias" },
          instanceId: ctx.harnessInstanceId,
          sourceId: "acp-local",
        });
        const session = await adapter.startSession(ctx);
        await session.stop();
        await adapter.close();

        const initParams = JSON.parse(await readFile(capLog, "utf8")) as {
          clientCapabilities?: { _meta?: unknown; terminal?: boolean };
        };
        expect(initParams.clientCapabilities?.terminal).toBe(true);
        expect(initParams.clientCapabilities?._meta).toEqual(devinClientMetadata);
      },
    );
  });
});

it("takes fx's reply for a refused model request only where it ends on one", () => {
  const refused = "API request failed · HTTP 402 · insufficient_funds: Add credit.";
  expect(fxReplyFailure(`5 MCP tools didn't fit.\n${refused}`)).toMatchObject({
    code: harnessUsageLimitFailureCode,
    message: refused,
    retryable: false,
  });
  expect(fxReplyFailure("API request failed · HTTP 429 · slow down")).toMatchObject({
    code: harnessUsageLimitFailureCode,
    retryable: true,
  });
  expect(fxReplyFailure("API request failed · HTTP 401")).toMatchObject({ code: "unauthorized" });
  expect(fxReplyFailure("API request failed · HTTP 503 · overloaded")).toMatchObject({
    code: "harness_error",
    retryable: true,
  });
  expect(fxReplyFailure(`The log says:\n${refused}\n\nAdd credit and try again.`)).toBeUndefined();
  expect(fxReplyFailure(`It ended with "${refused}"`)).toBeUndefined();
  expect(fxReplyFailure("")).toBeUndefined();
});
