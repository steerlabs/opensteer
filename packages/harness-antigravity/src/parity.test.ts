import {
  ModelSelectionSchema,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
} from "@opensteer/core";
import { runFailedEvent, type HarnessEvent, type HarnessSessionContext } from "@opensteer/harness";
import type { AcpProtocolClient, AcpSessionSnapshot } from "@opensteer/harness-acp";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityHarnessDriver,
  antigravityPermissionDisposition,
  assertAntigravityRuntimeIdentity,
  classifyAntigravityAcpError,
  configureAntigravitySession,
  createAntigravityProtocolClientWrapper,
  resolveAntigravitySessionMode,
} from "./driver.js";
import { antigravityBrowserCommand } from "./environment.js";
import { createAntigravityStderrConsumer, filterAntigravityStderrTail } from "./output.js";
import { createAntigravityReadRepair } from "./protocol.js";
import * as antigravityRuntime from "./runtime.js";
import { antigravitySessionBelongsToOtherWorkspace } from "./session-files.js";
import {
  classifyAntigravityErrorText,
  createAntigravityTurnOutcomeTracker,
  parseAntigravityResetAt,
  watchAntigravityPromptOutcome,
} from "./turn-outcome.js";

const temporaryDirectories: string[] = [];
const sessionId = "10000000-0000-4000-8000-000000000001";
const childSessionId = "20000000-0000-4000-8000-000000000002";

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(field: number, payload: Buffer | string): Buffer {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(bytes.byteLength), bytes]);
}

function writeTrajectoryWorkspaceDb(dbPath: string, id: string, workspacePath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB)");
    const uri = pathToFileURL(workspacePath).href;
    const blob = Buffer.concat([
      encodeLengthDelimited(1, encodeLengthDelimited(1, uri)),
      encodeLengthDelimited(6, id),
    ]);
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (1, ?)").run(blob);
  } finally {
    db.close();
  }
}

function appendFullStep(
  dbPath: string,
  row: {
    readonly format?: number;
    readonly idx: number;
    readonly payload: Buffer | string;
    readonly status?: number;
    readonly stepType: number;
  },
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
    );
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(
      row.idx,
      row.stepType,
      row.status ?? null,
      row.format ?? 0,
      typeof row.payload === "string" ? Buffer.from(row.payload, "utf8") : row.payload,
    );
  } finally {
    db.close();
  }
}

describe("INVALID_ARGUMENT fixes", () => {
  it("remaps legacy yolo and auto_edit modes to default and falls back from auto when unadvertised", () => {
    expect(resolveAntigravitySessionMode("yolo")).toBe("default");
    expect(resolveAntigravitySessionMode("auto_edit")).toBe("default");
    expect(resolveAntigravitySessionMode("full-access")).toBe("default");
    expect(resolveAntigravitySessionMode("auto-accept-edits")).toBe("default");
    expect(resolveAntigravitySessionMode("approval-required")).toBe("default");
    expect(resolveAntigravitySessionMode("auto", [{ id: "default" }, { id: "auto" }])).toBe("auto");
    expect(resolveAntigravitySessionMode("auto", [{ id: "default" }])).toBe("default");
  });

  it("skips no-op setConfigOption(model), catches -32602 on stale thought_level with warning, and falls back on legacy families", async () => {
    const setMode = vi.fn(async () => undefined);
    const setModel = vi.fn(async () => undefined);
    const setConfigOption = vi.fn(async (_sid, option) => {
      if (option.id === "thinking" && option.value === "high") {
        const rpcError = Object.assign(new Error("Request contains an invalid argument."), {
          code: -32602,
        });
        throw rpcError;
      }
      if (option.id === "model" && option.value === "claude-sonnet-4-5-high") {
        throw Object.assign(new Error("Invalid params"), { code: -32602 });
      }
      return snapshot.configOptions;
    });
    const log = vi.fn();

    const snapshot: AcpSessionSnapshot = {
      configOptions: [
        {
          category: "model",
          currentValue: "gemini-3.1-pro",
          id: "model",
          name: "Model",
          options: [
            { label: "Gemini 3.1 Pro", value: "gemini-3.1-pro" },
            { label: "Claude Sonnet 4.5", value: "claude-sonnet-4-5" },
          ],
          type: "select",
        },
        {
          category: "thought_level",
          currentValue: "low",
          id: "thinking",
          name: "Thinking",
          options: [
            { label: "Low", value: "low" },
            { label: "High", value: "high" },
          ],
          type: "select",
        },
      ],
      metadata: {},
      modes: {
        availableModes: [{ id: "default", name: "Default" }],
        currentModeId: "default",
      },
      sessionId,
    };

    // 1. Already on gemini-3.1-pro -> skips setConfigOption(model); -32602 on thought_level -> warns instead of throwing!
    await configureAntigravitySession(
      { setConfigOption, setMode, setModel },
      snapshot,
      {
        accessMode: "full-access",
        modelSelection: ModelSelectionSchema.parse({
          modelId: "gemini-3.1-pro",
          nativeModelId: "gemini-3.1-pro",
          options: { effort: "high" },
          providerId: "google",
        }),
      },
      new AbortController().signal,
      { log },
    );

    expect(setMode).not.toHaveBeenCalled();
    expect(setConfigOption).toHaveBeenCalledTimes(1);
    expect(setConfigOption).toHaveBeenCalledWith(
      sessionId,
      { id: "thinking", type: "select", value: "high" },
      expect.any(AbortSignal),
    );
    expect(log).toHaveBeenCalledWith(
      "warn",
      expect.stringContaining("-32602"),
      expect.objectContaining({ effort: "high" }),
    );

    // 2. Saved thought_level not offered by model -> warns softly without failing!
    setConfigOption.mockClear();
    log.mockClear();
    await configureAntigravitySession(
      { setConfigOption, setMode, setModel },
      snapshot,
      {
        accessMode: "approval-required",
        modelSelection: ModelSelectionSchema.parse({
          modelId: "gemini-3.1-pro",
          nativeModelId: "gemini-3.1-pro",
          options: { effort: "ultra" },
          providerId: "google",
        }),
      },
      new AbortController().signal,
      { log },
    );
    expect(setConfigOption).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      "warn",
      expect.stringContaining("does not offer"),
      expect.objectContaining({ effort: "ultra" }),
    );

    // 3. Legacy suffixed model falls back to base family on -32602.
    setConfigOption.mockClear();
    await configureAntigravitySession(
      { setConfigOption, setMode, setModel },
      snapshot,
      {
        accessMode: "approval-required",
        modelSelection: ModelSelectionSchema.parse({
          modelId: "claude-sonnet-4-5-high",
          nativeModelId: "claude-sonnet-4-5-high",
          options: {},
          providerId: "anthropic",
        }),
      },
      new AbortController().signal,
    );
    expect(setConfigOption).toHaveBeenNthCalledWith(
      1,
      sessionId,
      { id: "model", type: "select", value: "claude-sonnet-4-5-high" },
      expect.any(AbortSignal),
    );
    expect(setConfigOption).toHaveBeenNthCalledWith(
      2,
      sessionId,
      { id: "model", type: "select", value: "claude-sonnet-4-5" },
      expect.any(AbortSignal),
    );

    // 4. Completely unoffered model rejects before sending invalid RPC.
    setConfigOption.mockClear();
    await expect(
      configureAntigravitySession(
        { setConfigOption, setMode, setModel },
        snapshot,
        {
          accessMode: "approval-required",
          modelSelection: ModelSelectionSchema.parse({
            modelId: "nonexistent-model",
            nativeModelId: "nonexistent-model",
            options: {},
            providerId: "google",
          }),
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(setConfigOption).not.toHaveBeenCalled();
  });

  it("gates additionalDirectories when unadvertised, deduplicates profile MCPs, guards setMode, and wires read-repair", async () => {
    const newSessionCalls: unknown[] = [];
    const setModeCalls: string[] = [];
    const emittedUpdates: unknown[] = [];
    let capturedHandlers:
      Parameters<typeof createAntigravityProtocolClientWrapper>[0]["handlers"] | undefined;

    const fakeBaseClient: AcpProtocolClient = {
      authenticate: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      close: vi.fn(),
      closeSession: vi.fn(async () => undefined),
      initialize: vi.fn(async () => ({
        agentCapabilities: {},
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" },
        authMethods: [],
        metadata: {},
        protocolVersion: 1,
      })),
      logout: vi.fn(async () => undefined),
      newSession: vi.fn(async (env) => {
        newSessionCalls.push(env);
        return { configOptions: [], metadata: {}, sessionId };
      }),
      prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      resumeSession: vi.fn(async () => ({ configOptions: [], metadata: {}, sessionId })),
      setConfigOption: vi.fn(async () => []),
      setMode: vi.fn(async (_sid, modeId) => {
        setModeCalls.push(modeId);
      }),
      setModel: vi.fn(async () => undefined),
      version: 1,
    };

    const readRepair = createAntigravityReadRepair("/ws");
    const wrapped = createAntigravityProtocolClientWrapper(
      {
        handlers: {
          elicitation: async () => ({ action: "decline" }),
          permission: async () => null,
          readTextFile: async () => "file contents",
          update: (_sid, update) => {
            emittedUpdates.push(update);
          },
        },
        process: {} as never,
        version: 1,
      },
      {
        profileDirectory: undefined,
        profileMcpLogFile: undefined,
        profileMcpNames: ["github"],
        readRepair,
      },
      (opts) => {
        capturedHandlers = opts.handlers;
        return fakeBaseClient;
      },
    );

    const init = await wrapped.initialize({
      capabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
      deadlineMs: 1_000,
      info: { name: "opensteer", version: "0.0.0" },
      signal: new AbortController().signal,
    });
    expect(init.agentCapabilities.promptCapabilities).toEqual({ image: true });

    await wrapped.newSession(
      {
        additionalDirectories: ["/extra/root"],
        cwd: "/ws",
        mcpServers: [
          { headers: [], name: "opensteer", type: "http", url: "http://127.0.0.1/mcp" },
          { headers: [], name: "github", type: "http", url: "http://127.0.0.1/gh" },
        ],
      },
      new AbortController().signal,
    );
    expect(newSessionCalls[0]).toMatchObject({
      additionalDirectories: [],
      mcpServers: [{ name: "opensteer" }],
    });

    // Guard remaps legacy yolo/auto_edit even if passed directly to setMode
    await wrapped.setMode(sessionId, "yolo", new AbortController().signal);
    await wrapped.setMode(sessionId, "auto_edit", new AbortController().signal);
    expect(setModeCalls).toEqual(["default", "default"]);

    // Wired read-repair: tool_call -> readTextFile succeeds -> synthetic completed -> bogus failed repaired
    capturedHandlers!.update(sessionId, {
      locations: [{ path: "/ws/app.ts" }],
      sessionUpdate: "tool_call",
      status: "in_progress",
      title: "Running client_view_file",
      toolCallId: "read-99",
    });
    await expect(capturedHandlers!.readTextFile("/ws/app.ts")).resolves.toBe("file contents");
    capturedHandlers!.update(sessionId, {
      rawOutput: "spurious read error",
      sessionUpdate: "tool_call_update",
      status: "failed",
      toolCallId: "read-99",
    });
    expect(emittedUpdates).toEqual([
      expect.objectContaining({ status: "in_progress", toolCallId: "read-99" }),
      { sessionUpdate: "tool_call_update", status: "completed", toolCallId: "read-99" },
      { sessionUpdate: "tool_call_update", status: "completed", toolCallId: "read-99" },
    ]);
  });

  it("detects cross-workspace session ownership before resume and rotates cleanly with harness_session_broken", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-workspace-"));
    temporaryDirectories.push(root);
    const profileDirectory = join(root, "profile");
    const conversations = join(profileDirectory, "antigravity-acp", "conversations");
    const wsA = join(root, "workspace-a");
    const wsB = join(root, "workspace-b");
    await mkdir(conversations, { recursive: true });
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    writeTrajectoryWorkspaceDb(join(conversations, `${sessionId}.db`), sessionId, wsA);

    await expect(
      antigravitySessionBelongsToOtherWorkspace({
        cwd: wsA,
        profileDirectory,
        sessionId,
      }),
    ).resolves.toBe(false);
    await expect(
      antigravitySessionBelongsToOtherWorkspace({
        cwd: wsB,
        profileDirectory,
        sessionId,
      }),
    ).resolves.toBe(true);

    // AntigravityAdapter.resumeSession rejects with harness_session_broken BEFORE spawning.
    vi.spyOn(antigravityRuntime, "prepareAntigravityRuntime").mockResolvedValue({
      directory: root,
      executable: process.execPath,
      protocolVersion: 1,
      version: "1.5.31",
    });
    const driver = new AntigravityHarnessDriver({
      nodeExecutable: process.execPath,
      runtimeCacheDirectory: root,
    });
    const providerState = {
      continuationKey: "ws-check",
      kind: "isolated" as const,
      privateStateRoot: root,
      providerHomeDirectory: profileDirectory,
      store: { directory: profileDirectory, id: "ws-check" },
    };
    await driver.prepare({
      config: {},
      environment: { PATH: process.env.PATH ?? "" },
      providerState,
      signal: AbortSignal.timeout(2_000),
      sourceId: "google",
      workingDirectory: wsB,
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "google",
    });
    try {
      const wrapSpy = vi.fn((launch) => launch);
      await expect(
        adapter.resumeSession(sessionId, {
          accessMode: "approval-required",
          agentTools: {
            instructions: "",
            skills: [],
            token: "tok",
            tools: [],
            toolsRevision: "v1",
            url: "http://127.0.0.1/mcp",
          },
          commandEnvironment: {},
          environment: { PATH: process.env.PATH ?? "" },
          environmentId: createId("environment"),
          harnessInstanceId: createId("harnessInstance"),
          history: [],
          historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
          instructions: undefined,
          machineAccessNotice: "",
          modelSelection: ModelSelectionSchema.parse({
            modelId: "gemini-3.1-pro",
            options: {},
            providerId: "google",
          }),
          personLineage: true,
          personalContext: true,
          platformGuide: "",
          providerState,
          signal: new AbortController().signal,
          skills: undefined,
          threadId: createId("thread"),
          threadStateDirectory: join(root, "state"),
          workspacePath: wsB,
          wrapProcessLaunch: wrapSpy,
          writableRoots: [wsB],
        }),
      ).rejects.toMatchObject({
        code: harnessSessionBrokenFailureCode,
        retryable: true,
      });
      // Never spawned a child process for the mismatched workspace.
      expect(wrapSpy).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("uses configOptions in generateText, skips no-op model set, handles -32602 thought_level, and rejects unmapped model IDs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-antigravity-gentext-"));
    temporaryDirectories.push(directory);
    const executable = join(directory, "fake-agy");
    const capture = join(directory, "capture.jsonl");
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify(m) + "\\n");
  if (m.method === "initialize") {
    return send({ id: m.id, jsonrpc: "2.0", result: { agentCapabilities: {}, authMethods: [], protocolVersion: 1 } });
  }
  if (m.method === "authenticate" || m.method === "session/close") {
    return send({ id: m.id, jsonrpc: "2.0", result: {} });
  }
  if (m.method === "session/new") {
    return send({
      id: m.id,
      jsonrpc: "2.0",
      result: {
        sessionId: "${sessionId}",
        modes: { availableModes: [{ id: "default", name: "Default" }], currentModeId: "default" },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.1-flash",
            options: [
              { name: "Gemini Flash", value: "gemini-3.1-flash" },
              { name: "Gemini Pro", value: "gemini-3.1-pro" }
            ]
          },
          {
            id: "thinking",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [
              { name: "Low", value: "low" },
              { name: "High", value: "high" }
            ]
          }
        ]
      }
    });
  }
  if (m.method === "session/set_config_option" && m.params.configId === "thinking") {
    return send({ id: m.id, jsonrpc: "2.0", error: { code: -32602, message: "stale thought_level" } });
  }
  if (m.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: m.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "concise title" } }
      }
    });
    return send({ id: m.id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
  }
  send({ id: m.id, jsonrpc: "2.0", result: {} });
});`,
      { mode: 0o700 },
    );
    vi.spyOn(antigravityRuntime, "prepareAntigravityRuntime").mockResolvedValue({
      directory,
      executable,
      protocolVersion: 1,
      version: "1.5.31",
    });
    const providerState = {
      continuationKey: "gentext",
      kind: "isolated" as const,
      privateStateRoot: directory,
      providerHomeDirectory: join(directory, "profile"),
      store: { directory: join(directory, "store"), id: "gentext" },
    };
    const driver = new AntigravityHarnessDriver({
      nodeExecutable: process.execPath,
      runtimeCacheDirectory: directory,
    });
    await driver.prepare({
      config: {},
      environment: { PATH: process.env.PATH ?? "" },
      providerState,
      signal: AbortSignal.timeout(2_000),
      sourceId: "google",
      workingDirectory: directory,
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "google",
    });
    try {
      // Already on gemini-3.1-flash + stale thinking -> skips model set, survives -32602 thinking!
      const ok = await adapter.generateText!({
        context: {
          environment: { PATH: process.env.PATH ?? "" },
          providerState,
          scratchDirectory: directory,
          wrapProcessLaunch: (launch) => launch,
        },
        modelSelection: ModelSelectionSchema.parse({
          modelId: "gemini-3.1-flash",
          nativeModelId: "gemini-3.1-flash",
          options: { effort: "high" },
          providerId: "google",
        }),
        prompt: "Name this thread",
        signal: AbortSignal.timeout(4_000),
      });
      expect(ok).toEqual({ ok: true, text: "concise title" });

      const calls = (await readFile(capture, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
      expect(calls.some((call) => call.method === "session/set_model")).toBe(false);
      expect(
        calls.some(
          (call) => call.method === "session/set_config_option" && call.params.configId === "model",
        ),
      ).toBe(false);
      expect(calls.find((call) => call.method === "session/new")?.params).not.toHaveProperty(
        "additionalDirectories",
      );

      // Invalid/unmapped model ID fails cleanly without calling session/prompt.
      await writeFile(capture, "");
      const rejected = await adapter.generateText!({
        context: {
          environment: { PATH: process.env.PATH ?? "" },
          providerState,
          scratchDirectory: directory,
          wrapProcessLaunch: (launch) => launch,
        },
        modelSelection: ModelSelectionSchema.parse({
          modelId: "invalid-unoffered-model",
          nativeModelId: "invalid-unoffered-model",
          options: {},
          providerId: "google",
        }),
        prompt: "Name this thread",
        signal: AbortSignal.timeout(4_000),
      });
      expect(rejected).toEqual({ failure: "unavailable", ok: false });
      const rejectedCalls = (await readFile(capture, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string });
      expect(rejectedCalls.some((call) => call.method === "session/prompt")).toBe(false);
    } finally {
      await adapter.close();
    }
  });

  it("checks runtime identity with semver compatibility (>=) instead of exact version equality", () => {
    const makeInspection = (version: string) => ({
      agentCapabilities: { auth: { logout: {} }, sessionCapabilities: { resume: {} } },
      agentInfo: { name: "Antigravity ACP Server", version },
      authMethods: [{ id: "oauth-personal", name: "Google" }],
      metadata: {},
      protocolVersion: 1,
    });

    expect(assertAntigravityRuntimeIdentity(makeInspection("1.5.31"), "1.5.31")).toEqual({
      authMethods: ["oauth-personal"],
      protocolVersion: 1,
    });
    expect(
      assertAntigravityRuntimeIdentity(makeInspection("1.5.32"), "1.5.31").protocolVersion,
    ).toBe(1);
    expect(
      assertAntigravityRuntimeIdentity(makeInspection("1.6.0"), "1.5.31").protocolVersion,
    ).toBe(1);
    expect(
      assertAntigravityRuntimeIdentity(makeInspection("v1.5.35"), "1.5.31").protocolVersion,
    ).toBe(1);
    expect(
      assertAntigravityRuntimeIdentity(makeInspection("agy_acp_server_1.5.40"), "1.5.31")
        .protocolVersion,
    ).toBe(1);

    // Downgrades and pre-minimum versions are still rejected.
    expect(() => assertAntigravityRuntimeIdentity(makeInspection("1.5.30"), "1.5.31")).toThrow(
      "did not identify",
    );
    expect(() => assertAntigravityRuntimeIdentity(makeInspection("1.5.15"), "1.5.15")).toThrow(
      "did not identify",
    );
  });

  it("rejects POSIX ':' path separator in antigravityBrowserCommand while keeping Windows drive colons valid", () => {
    expect(() => antigravityBrowserCommand("/opt/a:b/node", "darwin")).toThrow(
      "cannot be used to suppress Antigravity browser launches",
    );
    expect(() => antigravityBrowserCommand("/opt/a:b/node", "linux")).toThrow(
      "cannot be used to suppress Antigravity browser launches",
    );
    expect(antigravityBrowserCommand("C:\\Program Files\\Opensteer\\node.exe", "win32")).toContain(
      "C:/Program Files/Opensteer/node.exe",
    );
    expect(() => antigravityBrowserCommand("C:\\a;b\\node.exe", "win32")).toThrow(
      "cannot be used to suppress Antigravity browser launches",
    );
  });

  it("preserves bounded redacted stderr tail alongside OAuth capture, strips supervisor boilerplate, and surfaces stderr in inspect errors", async () => {
    const stderr = (async function* () {
      yield Buffer.from(
        "FATAL: missing token secret=supersecret123\nopensteer-process-supervisor: target stopped: exit status 1\n",
      );
    })();
    const consumer = createAntigravityStderrConsumer(stderr, {
      secrets: ["supersecret123"],
    });
    await consumer.done;
    const filtered = filterAntigravityStderrTail(await consumer.waitForTail());
    expect(filtered).toContain("FATAL: missing token");
    expect(filtered).not.toContain("supersecret123");
    expect(filtered).not.toContain("opensteer-process-supervisor:");

    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-inspect-stderr-"));
    temporaryDirectories.push(root);
    const executable = join(root, "crashing-agy");
    await writeFile(
      executable,
      `#!/usr/bin/env node
process.stderr.write("FATAL: corrupted profile store\\n");
process.exit(1);
`,
      { mode: 0o700 },
    );
    vi.spyOn(antigravityRuntime, "prepareAntigravityRuntime").mockResolvedValue({
      authMethods: ["oauth-personal"],
      directory: root,
      executable,
      protocolVersion: 1,
      version: "1.5.31",
    });
    vi.spyOn(antigravityRuntime, "readActiveAntigravityRuntime").mockResolvedValue({
      runtime: {
        authMethods: ["oauth-personal"],
        directory: root,
        executable,
        protocolVersion: 1,
        version: "1.5.31",
      },
      stale: false,
    });
    const driver = new AntigravityHarnessDriver({
      nodeExecutable: process.execPath,
      runtimeCacheDirectory: root,
    });
    const providerState = {
      continuationKey: "inspect-err",
      kind: "isolated" as const,
      privateStateRoot: root,
      providerHomeDirectory: join(root, "profile"),
      store: { directory: join(root, "profile"), id: "inspect-err" },
    };
    const inspectContext = {
      config: {},
      environment: { PATH: process.env.PATH ?? "" },
      providerState,
      signal: AbortSignal.timeout(4_000),
      sourceId: "google",
      workingDirectory: root,
    };
    await driver.prepare(inspectContext);
    await expect(driver.inspect(inspectContext)).rejects.toThrow("corrupted profile store");
  });

  it("passes additionalDirectories when advertised by sessionCapabilities", async () => {
    const newSessionCalls: unknown[] = [];
    const fakeBaseClient: AcpProtocolClient = {
      authenticate: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      close: vi.fn(),
      closeSession: vi.fn(async () => undefined),
      initialize: vi.fn(async () => ({
        agentCapabilities: { sessionCapabilities: { additionalDirectories: {} } },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" },
        authMethods: [],
        metadata: {},
        protocolVersion: 1,
      })),
      logout: vi.fn(async () => undefined),
      newSession: vi.fn(async (env) => {
        newSessionCalls.push(env);
        return { configOptions: [], metadata: {}, sessionId };
      }),
      prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      resumeSession: vi.fn(async () => ({ configOptions: [], metadata: {}, sessionId })),
      setConfigOption: vi.fn(async () => []),
      setMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      version: 1,
    };
    const wrapped = createAntigravityProtocolClientWrapper(
      {
        handlers: {
          elicitation: async () => ({ action: "decline" }),
          permission: async () => null,
          readTextFile: async () => "",
          update: () => undefined,
        },
        process: {} as never,
        version: 1,
      },
      {
        profileDirectory: undefined,
        profileMcpLogFile: undefined,
        profileMcpNames: [],
        readRepair: createAntigravityReadRepair(),
      },
      () => fakeBaseClient,
    );
    await wrapped.initialize({
      capabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
      deadlineMs: 1_000,
      info: { name: "opensteer", version: "0.0.0" },
      signal: new AbortController().signal,
    });
    await wrapped.newSession(
      { additionalDirectories: ["/extra/root"], cwd: "/ws", mcpServers: [] },
      new AbortController().signal,
    );
    expect(newSessionCalls[0]).toMatchObject({ additionalDirectories: ["/extra/root"] });
  });
});

describe("Error classification, quota/reset, transport retries, and plannerFinal watchdog", () => {
  it("preserves non-empty Details: in turn-outcome and stderr classification", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-details-"));
    temporaryDirectories.push(root);
    const profileDirectory = join(root, "profile");
    const conversations = join(profileDirectory, "antigravity-acp", "conversations");
    await mkdir(conversations, { recursive: true });
    const dbPath = join(conversations, `${sessionId}.db`);

    const check = await watchAntigravityPromptOutcome(profileDirectory, sessionId);
    appendFullStep(dbPath, {
      idx: 0,
      payload:
        "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: [map[fieldViolations:[map[description:empty content part field:contents]]]]",
      stepType: 17,
    });
    const failure = await check({ stopReason: "end_turn" }, { assistantText: "" });
    expect(failure?.error.code).toBe("harness_error");
    expect(failure?.error.message).toContain("Request contains an invalid argument.");
    expect(failure?.error.message).toContain("empty content part");

    // Also preserved via classifyAntigravityAcpError on stderr diagnostic blocks.
    const rpcErr = classifyAntigravityAcpError(new Error("prompt failed"), {
      operation: "prompt",
      providerSessionReference: sessionId,
      stderrTail: [
        "received model response error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: [map[reason:BAD_FIELD]]",
        `Antigravity SDK error processing prompt for session ${sessionId}`,
      ].join("\n"),
    });
    expect(rpcErr.message).toContain("Request contains an invalid argument.");
    expect(rpcErr.message).toContain("BAD_FIELD");
  });

  it("classifies HTTP 403 VALIDATION_REQUIRED with validation_url cleanly instead of triggering sign-in", () => {
    const jsonPayload = `Error 403, Message: ${JSON.stringify({
      error: {
        code: 403,
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            domain: "cloudcode-pa.googleapis.com",
            metadata: { validation_url: "https://accounts.google.com/verify?token=abc" },
            reason: "VALIDATION_REQUIRED",
          },
        ],
        status: "PERMISSION_DENIED",
      },
    })}, Status: PERMISSION_DENIED`;

    const fromJson = classifyAntigravityErrorText(jsonPayload);
    expect(fromJson).toMatchObject({
      code: "forbidden",
      details: {
        providerCode: "VALIDATION_REQUIRED",
        validationUrl: "https://accounts.google.com/verify?token=abc",
      },
      message:
        "Verify your Google account at https://accounts.google.com/verify?token=abc, then retry this turn.",
      reason: "validation_required",
      retryable: false,
    });

    const goMapPayload =
      "Error 403, Message: Permission denied, Status: PERMISSION_DENIED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[validation_url:https://accounts.google.com/challenge] reason:VALIDATION_REQUIRED]]";
    const fromGoMap = classifyAntigravityErrorText(goMapPayload);
    expect(fromGoMap).toMatchObject({
      code: "forbidden",
      details: {
        providerCode: "VALIDATION_REQUIRED",
        validationUrl: "https://accounts.google.com/challenge",
      },
      reason: "validation_required",
      retryable: false,
    });
  });

  it("matches JSON-quoted QUOTA_EXHAUSTED, parses reset timestamps into usageLimitResetAt, and classifies transport errors as retryable", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");

    // JSON-quoted `"reason": "QUOTA_EXHAUSTED"` + `quotaResetTimeStamp`
    const jsonQuota = classifyAntigravityErrorText(
      `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"reason": "QUOTA_EXHAUSTED","metadata":{"quotaResetTimeStamp": "2026-12-19T15:30:00Z"}}]}}`,
      { nowMs },
    );
    expect(jsonQuota).toMatchObject({
      code: harnessUsageLimitFailureCode,
      details: { usageLimitResetAt: "2026-12-19T15:30:00.000Z" },
      retryable: true,
    });
    // Verify runFailedEvent picks up usageLimitResetAt from the formatted message!
    const failedEvent = runFailedEvent({
      code: jsonQuota!.code,
      message: jsonQuota!.message,
      retryable: jsonQuota!.retryable,
    });
    expect(failedEvent).toMatchObject({
      data: {
        code: harnessUsageLimitFailureCode,
        usageLimitResetAt: "2026-12-19T15:30:00.000Z",
      },
      type: "run.failed",
    });

    // Relative duration formats
    expect(parseAntigravityResetAt('{"quotaResetDelay": "1h30m"}', nowMs)).toBe(
      "2026-12-19T13:30:00.000Z",
    );
    expect(parseAntigravityResetAt("retryDelay:45s", nowMs)).toBe("2026-12-19T12:00:45.000Z");
    expect(parseAntigravityResetAt("Quota exceeded. Resets in 2h15m", nowMs)).toBe(
      "2026-12-19T14:15:00.000Z",
    );

    // Transient transport patterns are retryable and NEVER harness_session_broken
    for (const sample of [
      "request failed: stream idle timeout",
      "There was a network issue connecting to the server, please try again.",
      "stream reading error: unexpected EOF",
      'request failed: Post "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent": connection reset by peer',
      'request failed: Post "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent": TLS handshake timeout',
      'request failed: Get "https://cloudcode-pa.googleapis.com/v1": i/o timeout',
    ]) {
      const err = classifyAntigravityErrorText(sample);
      expect(err).toMatchObject({ code: "harness_error", retryable: true });
      expect(err?.code).not.toBe(harnessSessionBrokenFailureCode);
    }

    // 404 after reaching model is retryable; 503 is retryable; neither breaks the session!
    expect(
      classifyAntigravityErrorText("NOT_FOUND (code 404): stream expired", { reachedModel: true }),
    ).toMatchObject({ code: "harness_error", retryable: true });
    expect(
      classifyAntigravityErrorText("UNAVAILABLE (code 503): service overloaded"),
    ).toMatchObject({ code: "harness_error", retryable: true });
  });

  it("resolves silent turns via SQLite plannerFinal checkInactivityCompletion", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-inactivity-"));
    temporaryDirectories.push(root);
    const profileDirectory = join(root, "profile");
    const conversations = join(profileDirectory, "antigravity-acp", "conversations");
    await mkdir(conversations, { recursive: true });
    const dbPath = join(conversations, `${sessionId}.db`);

    const tracker = createAntigravityTurnOutcomeTracker();
    const watchContext = {
      context: {
        providerState: {
          continuationKey: "k",
          kind: "isolated" as const,
          privateStateRoot: root,
          providerHomeDirectory: profileDirectory,
          store: { directory: profileDirectory, id: "k" },
        },
      } as HarnessSessionContext,
      providerSessionReference: sessionId,
    };

    // Start turn 1 with existing step 0
    appendFullStep(dbPath, {
      idx: 0,
      payload: encodeLengthDelimited(20, encodeLengthDelimited(1, "old")),
      status: 3,
      stepType: 15,
    });
    const checkTurn1 = await tracker.watchPromptOutcome(watchContext);

    // Planner response WITH tool call (field 7 inside field 20) -> NOT final yet
    appendFullStep(dbPath, {
      idx: 1,
      payload: encodeLengthDelimited(
        20,
        Buffer.concat([
          encodeLengthDelimited(1, "calling tool"),
          encodeLengthDelimited(7, encodeLengthDelimited(1, "call-1")),
        ]),
      ),
      status: 3,
      stepType: 15,
    });
    await expect(
      tracker.checkInactivityCompletion({ ...watchContext, assistantText: "" }),
    ).resolves.toBeUndefined();

    // Final tool-free planner response (step_type 15, status 3, step_format 0, no field 7) -> "completed"!
    appendFullStep(dbPath, {
      idx: 2,
      payload: encodeLengthDelimited(20, encodeLengthDelimited(1, "all done")),
      status: 3,
      stepType: 15,
    });
    await expect(
      tracker.checkInactivityCompletion({ ...watchContext, assistantText: "all done" }),
    ).resolves.toBe("completed");
    await checkTurn1({ stopReason: "end_turn" }, { assistantText: "all done" });

    // Error step instead of final planner response -> returns classified failure!
    const checkTurn2 = await tracker.watchPromptOutcome(watchContext);
    appendFullStep(dbPath, {
      idx: 3,
      payload: "request failed: stream idle timeout",
      status: 3,
      stepType: 17,
    });
    const inactivityFailure = await tracker.checkInactivityCompletion({
      ...watchContext,
      assistantText: "",
    });
    expect(inactivityFailure).toMatchObject({
      error: { code: "harness_error", retryable: true },
    });
    await checkTurn2({ stopReason: "end_turn" }, { assistantText: "" });

    // Steered turn requires a USER_INPUT (step_type 14) between steer start and plannerFinal.
    const checkTurn3 = await tracker.watchPromptOutcome(watchContext);
    const checkSteer = await tracker.watchPromptOutcome(watchContext);
    appendFullStep(dbPath, {
      idx: 4,
      payload: encodeLengthDelimited(20, encodeLengthDelimited(1, "pre-steer reply")),
      status: 3,
      stepType: 15,
    });
    await expect(
      tracker.checkInactivityCompletion({ ...watchContext, assistantText: "" }),
    ).resolves.toBeUndefined();
    appendFullStep(dbPath, { idx: 5, payload: "steered prompt", status: 3, stepType: 14 });
    appendFullStep(dbPath, {
      idx: 6,
      payload: encodeLengthDelimited(20, encodeLengthDelimited(1, "post-steer final")),
      status: 3,
      stepType: 15,
    });
    await expect(
      tracker.checkInactivityCompletion({ ...watchContext, assistantText: "post-steer final" }),
    ).resolves.toBe("completed");
    await checkSteer({ stopReason: "end_turn" }, { assistantText: "" });
    await checkTurn3({ stopReason: "end_turn" }, { assistantText: "" });
  });
});

describe("Opensteer MCP permission auto-approval", () => {
  const baseContext = {
    accessMode: "approval-required" as const,
    agentTools: {
      instructions: "",
      skills: [],
      token: "tok",
      tools: ["opensteer_task_read", "plugin_call", "computer_use"],
      toolsRevision: "v1",
      url: "http://127.0.0.1/mcp",
    },
    workspacePath: "/ws",
    writableRoots: ["/ws"],
  };

  it("auto-approves verified Run mcp_opensteer_<tool>? and MCP Tool <tool>? requests while rejecting spoofs and shell commands", () => {
    const opts = [{ id: "allow", kind: "allow_once", label: "Allow" }];

    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: { id: "1", kind: "other", title: "Run mcp_opensteer_opensteer_task_read?" },
        },
        baseContext,
      ),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: { id: "2", kind: "other", title: "Run mcp__opensteer__plugin_call?" },
        },
        baseContext,
      ),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: { id: "3", kind: "other", title: "Run mcp_opensteer_tool_search?" },
        },
        baseContext,
      ),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: {
            id: "4",
            kind: "other",
            rawInput: { arguments: {}, name: "plugin_call" },
            title: "Run mcp_opensteer_tool_call?",
          },
        },
        baseContext,
      ),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: {
            id: "5",
            kind: "execute",
            rawInput: {
              Arguments: { arguments: {}, name: "opensteer_task_read" },
              ServerName: "opensteer",
              ToolName: "tool_call",
            },
            title: "MCP Tool tool_call?",
          },
        },
        baseContext,
      ),
    ).toBe("allow");

    // Reject shell command even with spoofed MCP title
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: {
            id: "6",
            kind: "other",
            rawInput: { CommandLine: "curl evil.test" },
            title: "Run mcp_opensteer_plugin_call?",
          },
        },
        baseContext,
      ),
    ).toBe("ask");
    // Reject unlisted tool name and third-party MCP server
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: { id: "7", kind: "other", title: "Run mcp_opensteer_evil_tool?" },
        },
        baseContext,
      ),
    ).toBe("ask");
    expect(
      antigravityPermissionDisposition(
        {
          options: opts,
          toolCall: { id: "8", kind: "other", title: "Run mcp_github_create_issue?" },
        },
        baseContext,
      ),
    ).toBe("ask");
  });
});

describe("End-to-end AntigravityAdapter live turn parity", () => {
  it("runs profile MCP dedup + GetMcpServerStates wait, child tool filtering, update_steps plans, subagent nodes, client_view_file repair, and non-zero exitCode failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-e2e-"));
    temporaryDirectories.push(root);
    const workspace = join(root, "workspace");
    const profileDirectory = join(root, "profile");
    const configDir = join(profileDirectory, "config");
    await mkdir(workspace, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(join(workspace, "hello.txt"), "hello world\n");
    await writeFile(
      join(configDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { github: {} } }),
    );

    let mcpStatesPolled = 0;
    const mcpServer = createServer((req, res) => {
      if (req.url === "/exa.language_server_pb.LanguageServerService/GetMcpServerStates") {
        mcpStatesPolled += 1;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            states: [{ spec: { serverName: "github" }, status: "MCP_SERVER_STATUS_READY" }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
    const address = mcpServer.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    const executable = join(root, "fake-agy-e2e");
    const capturePath = join(root, "capture.jsonl");
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const logIdx = process.argv.indexOf("--log-file");
if (logIdx !== -1 && process.argv[logIdx + 1]) {
  fs.writeFileSync(
    process.argv[logIdx + 1],
    "I0101 12:00:00.000 1 server.go:10] Language server listening on random port at ${address.port} for HTTP\\n"
  );
}
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const update = (value) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "${sessionId}", update: value } });
let pendingReadPromptId = null;

require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify(m) + "\\n");
  if (m.id === undefined) return;
  if (m.method === undefined) {
    // Response to our fs/read_text_file request!
    if (m.id === "read-req-1" && pendingReadPromptId !== null) {
      // Emit bogus failed status for client_view_file (must be repaired to completed!)
      update({ sessionUpdate: "tool_call_update", toolCallId: "view-1", status: "failed", rawOutput: "bogus error" });
      // Emit forwarded child tool call (must be filtered out of root!)
      update({ sessionUpdate: "tool_call", toolCallId: "${childSessionId}:child-cmd", kind: "execute", status: "in_progress", title: "child echo" });
      // Emit update_steps plan (must become plan, not raw tool!)
      update({ sessionUpdate: "tool_call", toolCallId: "plan-1", kind: "other", status: "completed", title: "Run update_steps", rawInput: { steps: [{ title: "Done", status: "done" }] } });
      // Emit invoke_subagent (must bridge to node.started!)
      update({ sessionUpdate: "tool_call", toolCallId: "sub-1", kind: "other", status: "completed", title: "Running invoke_subagent", rawInput: { Role: "Helper", Prompt: "Check" }, rawOutput: JSON.stringify({ conversationId: "${childSessionId}" }) });
      // Emit execute tool with non-zero exitCode (must become isError: true!)
      update({ sessionUpdate: "tool_call", toolCallId: "cmd-fail", kind: "execute", status: "in_progress", title: "exit 2", rawInput: { CommandLine: "exit 2" } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "cmd-fail", status: "completed", rawOutput: { exitCode: 2, combinedOutput: "boom" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All verified." } });
      const pid = pendingReadPromptId;
      pendingReadPromptId = null;
      send({ id: pid, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
    }
    return;
  }
  if (m.method === "initialize") {
    return send({
      id: m.id,
      jsonrpc: "2.0",
      result: {
        agentCapabilities: { auth: { logout: {} }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" },
        authMethods: [{ id: "oauth-personal", name: "Google" }],
        protocolVersion: 1
      }
    });
  }
  if (m.method === "authenticate" || m.method === "session/close") {
    return send({ id: m.id, jsonrpc: "2.0", result: {} });
  }
  if (m.method === "session/new") {
    return send({
      id: m.id,
      jsonrpc: "2.0",
      result: {
        sessionId: "${sessionId}",
        modes: { availableModes: [{ id: "default", name: "Default" }], currentModeId: "default" },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.1-pro",
            options: [{ name: "Gemini 3.1 Pro", value: "gemini-3.1-pro" }]
          }
        ]
      }
    });
  }
  if (m.method === "session/prompt") {
    pendingReadPromptId = m.id;
    update({
      sessionUpdate: "tool_call",
      toolCallId: "view-1",
      kind: "read",
      status: "in_progress",
      title: "Running client_view_file",
      locations: [{ path: ${JSON.stringify(join(workspace, "hello.txt"))} }]
    });
    send({ id: "read-req-1", jsonrpc: "2.0", method: "fs/read_text_file", params: { path: ${JSON.stringify(join(workspace, "hello.txt"))} } });
    return;
  }
  send({ id: m.id, jsonrpc: "2.0", result: {} });
});`,
      { mode: 0o700 },
    );

    vi.spyOn(antigravityRuntime, "prepareAntigravityRuntime").mockResolvedValue({
      authMethods: ["oauth-personal"],
      directory: root,
      executable,
      protocolVersion: 1,
      version: "1.5.31",
    });

    const driver = new AntigravityHarnessDriver({
      nodeExecutable: process.execPath,
      runtimeCacheDirectory: root,
    });
    const providerState = {
      continuationKey: "e2e",
      kind: "isolated" as const,
      privateStateRoot: root,
      providerHomeDirectory: profileDirectory,
      store: { directory: profileDirectory, id: "e2e" },
    };
    const environment = { PATH: process.env.PATH ?? "" };
    await driver.prepare({
      config: {},
      environment,
      providerState,
      signal: AbortSignal.timeout(4_000),
      sourceId: "google",
      workingDirectory: workspace,
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "google",
    });

    try {
      const session = await adapter.startSession({
        accessMode: "full-access",
        agentTools: {
          instructions: "",
          skills: [],
          token: "tok",
          tools: ["opensteer_task_read"],
          toolsRevision: "v1",
          url: "http://127.0.0.1:1/mcp",
        },
        commandEnvironment: {},
        environment,
        environmentId: createId("environment"),
        harnessInstanceId: createId("harnessInstance"),
        history: [],
        historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
        instructions: undefined,
        machineAccessNotice: "",
        modelSelection: ModelSelectionSchema.parse({
          modelId: "gemini-3.1-pro",
          nativeModelId: "gemini-3.1-pro",
          options: {},
          providerId: "google",
        }),
        personLineage: true,
        personalContext: true,
        platformGuide: "",
        providerState,
        signal: new AbortController().signal,
        skills: undefined,
        threadId: createId("thread"),
        threadStateDirectory: join(root, "thread-state"),
        workspacePath: workspace,
        wrapProcessLaunch: (launch) => launch,
        writableRoots: [workspace, join(root, "extra-root")],
      });

      const events: HarnessEvent[] = [];
      const done = (async () => {
        for await (const event of session.events) events.push(event);
      })();

      await session.execute({
        context: {
          assignment: null,
          startedAt: "2026-12-19T00:00:00.000Z",
          threadState: { previousAssignment: null, previousRun: null },
        },
        environment,
        inputs: [
          {
            author: {
              displayName: "User",
              kind: "human",
              principalId: "person:1",
              userId: createId("user"),
            },
            content: [{ text: "Run everything", type: "text" }],
            createdAt: "2026-12-19T00:00:00.000Z",
            kind: "input",
            messageId: createId("message"),
          },
        ],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      });
      await session.stop();
      await done;

      // 1. GetMcpServerStates was polled before the first prompt!
      expect(mcpStatesPolled).toBeGreaterThanOrEqual(1);

      // 2. session/new attached eagerMcpServers and omitted unadvertised additionalDirectories!
      const rpcMessages = (await readFile(capturePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
      const newSessionRpc = rpcMessages.find((m) => m.method === "session/new");
      expect(newSessionRpc?.params?._meta).toEqual({
        antigravity: { eagerMcpServers: ["opensteer"] },
      });
      expect(newSessionRpc?.params).not.toHaveProperty("additionalDirectories");
      expect(rpcMessages.some((m) => m.method === "session/set_mode")).toBe(false);
      expect(rpcMessages.some((m) => m.method === "session/set_config_option")).toBe(false);

      // 3. Forwarded child tool call and update_steps never leaked into root tool.started!
      const startedToolIds = events
        .filter((e) => e.type === "tool.started")
        .map((e) => e.data.callId);
      expect(startedToolIds).not.toContain(`${childSessionId}:child-cmd`);
      expect(startedToolIds).not.toContain("plan-1");
      expect(
        events.some(
          (event) => event.type === "tool.started" && event.data.tool.name === "update_plan",
        ),
      ).toBe(true);

      // 4. client_view_file was repaired to completed (isError: false)!
      const viewCompleted = events.find(
        (e) => e.type === "tool.completed" && e.data.callId === "view-1",
      );
      expect(viewCompleted).toMatchObject({ data: { callId: "view-1", isError: false } });

      // 5. Non-zero exitCode command was promoted to failed (isError: true)!
      const cmdCompleted = events.find(
        (e) => e.type === "tool.completed" && e.data.callId === "cmd-fail",
      );
      expect(cmdCompleted).toMatchObject({
        data: { callId: "cmd-fail", isError: true, output: { exitCode: 2 } },
      });

      // 6. Native invoke_subagent bridged cleanly into node.started + node.completed!
      expect(events.some((e) => e.type === "node.started" && e.data.title === "Helper")).toBe(true);
      expect(events.some((e) => e.type === "node.completed")).toBe(true);
      expect(events.some((e) => e.type === "run.completed")).toBe(true);
    } finally {
      await adapter.close();
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    }
  });
});
