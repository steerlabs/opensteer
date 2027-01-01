import { defaultLiveEventBufferItems, createToolImageStore } from "@opensteer/harness";
import { agentTools } from "@opensteer/agent-tools";
import { collisionSkills } from "@opensteer/shared/test-support/agentSkills";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  AccountInfo,
  ModelInfo,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  classifyHomeAuthFailure,
  heldToolCallTimeoutMs,
  normalizeToolOutput,
  ModelSelectionSchema,
  createId,
  harnessUsageLimitFailureCode,
  toolOutputTextMaxBytes,
  utf8ByteLength,
  type Message,
} from "@opensteer/core";
import {
  harnessInputHeader,
  harnessThreadContextPrompt,
  threadTitlePrompt,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessInput,
  type HarnessProcessLaunch,
  type HarnessSession,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workflowSessionRoot } from "./workflow-transcript.js";
import {
  fakeClaudeTreeScript,
  processIsAlive,
  readFakeClaudeTreeReport,
  type FakeClaudeTreeReport,
} from "./fake-claude-tree.test-support.js";
import { MINIMUM_CLAUDE_CODE_VERSION, TESTED_CLAUDE_CODE_VERSION } from "./config.js";
import {
  ClaudeHarnessDriver,
  type ClaudeAuthenticationProcess,
  type ClaudeAuthenticationProcessOptions,
  claudeAccessModeConfiguration,
  type ClaudeAgentSdk,
  type ClaudeQueryHandle,
} from "./index.js";

// A Run outside any task with nothing earlier to state, for a person whose
// time zone is unknown: its thread context is one fixed line, so these turns
// carry exactly that context and the inputs and reports each test names.
const noThreadContext = {
  assignment: null,
  threadState: { previousAssignment: null, previousRun: null },
  startedAt: "2026-08-22T00:00:00.000Z",
};

/** A person's input, under when they sent it. */
function person(text: string): string {
  return `Sent: Saturday, August 22, 2026, 12:00 AM UTC (2026-08-22T00:00+00:00).\n\n${text}`;
}

/** A Run's first input, a person's, which opens with the Run's thread context. */
function opening(text: string): string {
  return `${harnessThreadContextPrompt(noThreadContext)}\n\n${person(text)}`;
}

const temporaryDirectories: string[] = [];
const fakeClaudeExecutable = "/opt/fake/claude";
const testInputCreatedAt = "2026-08-22T00:00:00.000Z";
const testAgentThreadId = createId("thread");

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

const noComputersNotice = "No other computers are reachable from this Run.";

describe("Claude Agent SDK harness", () => {
  it("publishes main context evidence before completion", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        {
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "context-start",
          request_sent_wall_ms: 100,
          event: {
            type: "message_start",
            message: {
              usage: {
                input_tokens: 10,
                cache_read_input_tokens: 200_000,
                output_tokens: 5,
                cache_creation: { ephemeral_5m_input_tokens: 1 },
              },
            },
          },
        } as unknown as SDKMessage,
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Continue");
    await session.stop();
    await observer.done;
    const measurement = observer.events.find((event) => event.type === "run.context-measured");
    expect(measurement?.data).toMatchObject({
      usedTokens: 200_015,
      requestStartedAt: 100,
      promptCacheTtlMs: 300_000,
    });
    expect(
      observer.events.findIndex((event) => event.type === "run.context-measured"),
    ).toBeLessThan(observer.events.findIndex((event) => event.type === "run.completed"));
    await adapter.close();
  });

  it("runs the official CLI browser-code flow without forwarding credentials", async () => {
    const directory = await temporaryDirectory();
    const authentication = fakeAuthentication({
      output: [
        "Opening browser to sign in…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?state=ephemeral\nPaste code here if prompted > ",
      ],
    });
    let options: ClaudeAuthenticationProcessOptions | undefined;
    const driver = new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: {
        query: () => {
          throw new Error("unused");
        },
      },
      spawnAuthenticationProcess: (input) => {
        options = input;
        return authentication.process;
      },
    });
    const sessionContext = await context(directory);
    const started = await driver.authenticate({
      config: {},
      environment: sessionContext.environment,
      providerState: sessionContext.providerState,
      signal: sessionContext.signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });
    expect(started.status).toBe("pending");
    if (started.status !== "pending") throw new Error("Expected pending Claude sign-in");
    expect(started.challenge).toEqual({
      authorizationUrl: "https://claude.com/cai/oauth/authorize?state=ephemeral",
      inputPrompt: "Paste code here if prompted",
      kind: "browser-code",
    });
    expect(options?.environment.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options?.environment.CLAUDE_CONFIG_DIR).toBe(
      sessionContext.environment.CLAUDE_CONFIG_DIR,
    );
    expect(options?.executable).toBe(fakeClaudeExecutable);
    // Only the driver's own sign-in subprocess may run the login command.
    expect(options?.environment.DISABLE_LOGIN_COMMAND).toBeUndefined();
    expect(options?.environment.DISABLE_LOGOUT_COMMAND).toBeUndefined();
    await started.submit?.("one-time-code");
    expect(authentication.written).toEqual(["one-time-code\n"]);
    authentication.exit(0);
    await expect(started.result).resolves.toEqual({ status: "ready" });
  });

  it("treats a sign-in that completes without a browser URL as ready", async () => {
    const directory = await temporaryDirectory();
    const authentication = fakeAuthentication();
    authentication.exit(0);
    const started = await authenticationDriver(authentication).authenticate({
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });

    expect(started).toEqual({ status: "ready" });
  });

  it("removes a stored profile API key once the subscription sign-in completes", async () => {
    const directory = await temporaryDirectory();
    const providerState = testProviderState(directory, "isolated");
    const providerHome = providerState.providerHomeDirectory;
    if (!providerHome) throw new Error("Expected an isolated provider home");
    await mkdir(providerHome, { recursive: true });
    const apiKeyPath = join(providerHome, ".opensteer-anthropic-api-key");
    // The driver refuses to read a key other accounts on the computer could,
    // so the fixture stores it the way the driver's own sign-in does.
    await writeFile(apiKeyPath, "superseded-key\n", { mode: 0o600 });
    const authentication = fakeAuthentication({ output: ["visit https://claude.com/oauth\n"] });
    const started = await authenticationDriver(authentication).authenticate({
      config: {},
      environment: {},
      providerState,
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });

    if (started.status !== "pending") throw new Error("Expected pending Claude sign-in");
    authentication.exit(0);
    await expect(started.result).resolves.toEqual({ status: "ready" });
    await expect(readFile(apiKeyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a cancelled sign-in when the caller aborts the pending flow", async () => {
    const directory = await temporaryDirectory();
    const controller = new AbortController();
    const authentication = fakeAuthentication({ output: ["visit https://claude.com/oauth\n"] });
    const started = await authenticationDriver(authentication).authenticate({
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: controller.signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });

    if (started.status !== "pending") throw new Error("Expected pending Claude sign-in");
    controller.abort();
    await expect(started.result).resolves.toEqual({
      detail: "Claude sign-in was canceled",
      status: "failed",
    });
  });

  it("fails the sign-in instead of the Runner when the CLI stdin breaks", async () => {
    const directory = await temporaryDirectory();
    const authentication = fakeAuthentication({ output: ["visit https://claude.com/oauth\n"] });
    const started = await authenticationDriver(authentication).authenticate({
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });

    if (started.status !== "pending") throw new Error("Expected pending Claude sign-in");
    authentication.stdin.destroy(new Error("EPIPE"));
    await started.submit?.("one-time-code");
    const result = await started.result;
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("Expected a failed Claude sign-in");
    expect(result.detail).toMatch(/Claude sign-in could not/u);
  });

  it.each([
    ["Your plan does not include Claude Code", /plan.*Claude Code.*another account/iu],
    ["Authorization code expired", /code expired.*try again/iu],
    ["oauth_org_not_allowed", /organization.*another account/iu],
  ] as const)("explains a failed Claude login: %s", async (reason, guidance) => {
    const directory = await temporaryDirectory();
    const authentication = fakeAuthentication({
      output: ["visit https://claude.com/oauth\n", `Error: ${reason}\n`],
    });
    const started = await authenticationDriver(authentication).authenticate({
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });
    if (started.status !== "pending") throw new Error("Expected pending Claude sign-in");
    authentication.exit(1);
    await expect(started.result).resolves.toMatchObject({
      status: "failed",
      detail: expect.stringMatching(guidance),
    });
  });

  it("keeps a redacted tail of the CLI output in a failed sign-in", async () => {
    const directory = await temporaryDirectory();
    const authentication = fakeAuthentication({
      output: [
        "visit https://claude.com/oauth\n",
        "error: unexpected_login_error using os_secret_relay and key deployment-secret\n",
      ],
    });
    const started = await authenticationDriver(authentication).authenticate({
      config: {},
      environment: { OPENSTEER_TEST_API_KEY: "deployment-secret" },
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });

    if (started.status !== "pending") throw new Error("Expected pending Claude sign-in");
    authentication.exit(7);
    const result = await started.result;
    if (result.status !== "failed") throw new Error("Expected a failed Claude sign-in");
    expect(result.detail).toContain("exit 7");
    expect(result.detail).toContain("unexpected_login_error");
    expect(result.detail).not.toContain("os_secret_relay");
    expect(result.detail).not.toContain("deployment-secret");
    expect(result.detail.length).toBeLessThanOrEqual(500);
  });

  it("never signs an ambient profile out when its Opensteer record is removed", async () => {
    const directory = await temporaryDirectory();
    let spawned = 0;
    const driver = new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: {
        query: () => {
          throw new Error("unused");
        },
      },
      spawnAuthenticationProcess: () => {
        spawned += 1;
        const authentication = fakeAuthentication({ hold: false });
        authentication.exit(0);
        return authentication.process;
      },
    });
    const removal = {
      config: {},
      environment: {},
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    } as const;

    await driver.removeProfile?.({
      ...removal,
      providerState: testProviderState(directory, "ambient"),
    });
    expect(spawned).toBe(0);

    const isolated = testProviderState(directory, "isolated");
    if (!isolated.providerHomeDirectory) throw new Error("Expected an isolated provider home");
    await mkdir(isolated.providerHomeDirectory, { recursive: true });
    await driver.removeProfile?.({ ...removal, providerState: isolated });
    expect(spawned).toBe(1);
  });

  it("gates isolated macOS subscription accounts behind the Keychain qualification", async () => {
    const directory = await temporaryDirectory();
    const providerState = testProviderState(directory, "isolated");
    if (!providerState.providerHomeDirectory) {
      throw new Error("Expected an isolated provider home");
    }
    await mkdir(providerState.providerHomeDirectory, { recursive: true });
    const sdk = new FakeSdk(
      () => scriptedQuery([]),
      [
        {
          description: "Balanced model",
          displayName: "Sonnet",
          supportsEffort: false,
          value: "sonnet",
        },
      ],
    );

    const catalog = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk,
    }).inspect({
      config: {},
      environment: {},
      providerState,
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });

    expect(catalog.status).toBe("ready");
    expect(catalog.setupMethods?.map(({ methodId }) => methodId)).toEqual(
      process.platform === "darwin"
        ? ["claude-api-key"]
        : ["claude-subscription", "claude-console", "claude-sso", "claude-api-key"],
    );
  });

  it("classifies first-party authentication evidence without mistaking no subscription for login", async () => {
    const directory = await temporaryDirectory();
    const models: readonly ModelInfo[] = [
      {
        description: "Balanced model",
        displayName: "Sonnet",
        supportsEffort: false,
        value: "sonnet",
      },
    ];
    const inspection = {
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    } as const;

    const signedOut = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, null),
    }).inspect({ ...inspection, config: {} });
    expect(signedOut).toMatchObject({
      detail: "Sign in with an account that includes Claude Code.",
      status: "authentication-required",
    });

    const noSubscription = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, {
        apiProvider: "firstParty",
        subscriptionType: "none",
      }),
    }).inspect({ ...inspection, config: {} });
    expect(noSubscription).toMatchObject({
      detail: "Sign in with an account that includes Claude Code.",
      status: "authentication-required",
    });

    const noKeySource = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, {
        apiProvider: "firstParty",
        apiKeySource: "none",
        tokenSource: "none",
        subscriptionType: "none",
      }),
    }).inspect({ ...inspection, config: {} });
    expect(noKeySource.status).toBe("authentication-required");

    const apiKey = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, {
        apiKeySource: "ANTHROPIC_API_KEY",
        apiProvider: "firstParty",
        subscriptionType: "none",
      }),
    }).inspect({ ...inspection, config: {} });
    expect(apiKey.status).toBe("ready");

    const bedrock = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, null),
    }).inspect({
      ...inspection,
      config: {},
      sourceId: "bedrock",
    });
    expect(bedrock.status).toBe("ready");
    expect(bedrock.setupMethods).toEqual([]);
  });

  it("stores an Anthropic API key only in an isolated profile and injects it at runtime", async () => {
    const directory = await temporaryDirectory();
    const providerState = testProviderState(directory, "isolated");
    const providerHome = providerState.providerHomeDirectory;
    if (!providerHome) throw new Error("Expected an isolated provider home");
    await mkdir(providerHome, { recursive: true });
    const sdk = new FakeSdk(
      () => scriptedQuery([]),
      [
        {
          description: "Balanced model",
          displayName: "Sonnet",
          supportsEffort: false,
          value: "sonnet",
        },
      ],
    );
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const signal = new AbortController().signal;
    const started = await driver.authenticate(
      {
        config: {},
        environment: { ANTHROPIC_API_KEY: "deployment-key" },
        providerState,
        signal,
        sourceId: "anthropic",
        workingDirectory: directory,
      },
      { connectionSlot: "primary", methodId: "claude-api-key" },
    );
    expect(started).toMatchObject({
      challenge: { inputLabel: "Anthropic API key", kind: "secret-input" },
      status: "pending",
    });
    if (started.status !== "pending") throw new Error("Expected pending Claude API-key setup");
    await started.submit?.("profile-key");
    await expect(started.result).resolves.toEqual({ status: "ready" });
    expect(await readFile(join(providerHome, ".opensteer-anthropic-api-key"), "utf8")).toBe(
      "profile-key",
    );

    const catalog = await driver.inspect({
      config: {},
      environment: { ANTHROPIC_API_KEY: "deployment-key" },
      providerState,
      signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    });
    expect(sdk.inspections[0]?.env?.ANTHROPIC_API_KEY).toBe("profile-key");
    expect(catalog.setupMethods).toEqual(
      expect.arrayContaining([expect.objectContaining({ methodId: "claude-api-key" })]),
    );
  });
  it("maps every Opensteer access mode to an explicit Claude Code policy", () => {
    expect(claudeAccessModeConfiguration("approval-required")).toEqual({
      allowDangerouslySkipPermissions: false,
      permissionMode: "default",
    });
    expect(claudeAccessModeConfiguration("auto-accept-edits")).toEqual({
      allowDangerouslySkipPermissions: false,
      permissionMode: "acceptEdits",
    });
    expect(claudeAccessModeConfiguration("auto")).toEqual({
      allowDangerouslySkipPermissions: false,
      permissionMode: "auto",
    });
    expect(claudeAccessModeConfiguration("full-access")).toEqual({
      allowDangerouslySkipPermissions: true,
      permissionMode: "bypassPermissions",
    });
  });

  it("names the model by the spelling the account's endpoint answers to", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([initMessage(sessionId), successMessage(sessionId, "Done.")]);
    });
    const { adapter, session } = await openSession(sdk, {
      modelSelection: ModelSelectionSchema.parse({
        modelId: "claude-sonnet-5",
        nativeModelId: "anthropic/claude-sonnet-5",
        options: { effort: "medium" },
        providerId: "anthropic",
      }),
    });

    await send(session, "Which model is this?");
    await session.stop();
    await adapter.close();

    expect(sdk.calls[0]?.options.model).toBe("anthropic/claude-sonnet-5");
  });

  it("sends the selected reasoning level and fast mode, and neither when left to Claude Code", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([initMessage(sessionId), successMessage(sessionId, "Done.")]);
    });
    const selected = await openSession(sdk, {
      modelSelection: ModelSelectionSchema.parse({
        modelId: "claude-opus-5[1m]",
        options: { effort: "xhigh", fast: true },
        providerId: "anthropic",
      }),
    });
    await send(selected.session, "Go quickly");
    await selected.session.stop();
    await selected.adapter.close();
    const unset = await openSession(sdk, {
      modelSelection: ModelSelectionSchema.parse({
        modelId: "claude-opus-5[1m]",
        options: { effort: "default", fast: false },
        providerId: "anthropic",
      }),
    });
    await send(unset.session, "Take your time");
    await unset.session.stop();
    await unset.adapter.close();

    expect(sdk.calls[0]?.options).toMatchObject({
      effort: "xhigh",
      model: "claude-opus-5[1m]",
      settings: { fastMode: true, showThinkingSummaries: true },
      thinking: { type: "adaptive", display: "summarized" },
    });
    expect(sdk.calls[1]?.options.effort).toBeUndefined();
    expect(sdk.calls[1]?.options.settings).toEqual({
      showThinkingSummaries: true,
    });
  });

  it("sends every option a model lists, on a new process and on a live one", async () => {
    const setModel = vi.fn(async (_model: string) => {});
    const applyFlagSettings = vi.fn(async (_settings: unknown) => {});
    const sdk = new FakeSdk((parameters) => ({
      ...generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        for await (const input of streamingPrompt(parameters))
          if (input.shouldQuery !== false) yield successMessage(id, "Done");
      }),
      setModel,
      applyFlagSettings,
    }));
    const chosen = (options: Record<string, string | boolean>) =>
      ModelSelectionSchema.parse({ modelId: "claude-opus-4-6", options, providerId: "anthropic" });
    const first = { context: "200k", effort: "low", fast: false, thinking: true, ultracode: false };
    const { adapter, session, context } = await openSession(sdk, {
      modelSelection: chosen({ ...first, context: "1m", ultracode: true }),
    });
    const observer = observe(session.events);
    await send(session, "First");
    expect(sdk.calls[0]?.options).toMatchObject({
      effort: "low",
      model: "claude-opus-4-6[1m]",
      settings: { ultracode: true },
      thinking: { type: "adaptive" },
    });
    session.rebind!({ ...context, modelSelection: chosen({ ...first, effort: "high" }) });
    await send(session, "Second");
    expect(setModel).toHaveBeenLastCalledWith("claude-opus-4-6");
    expect(applyFlagSettings).toHaveBeenLastCalledWith({
      effortLevel: "high",
      fastMode: null,
      ultracode: null,
    });
    expect(sdk.calls).toHaveLength(1);
    // Claude Code reads the thinking switch only as it starts.
    session.rebind!({ ...context, modelSelection: chosen({ ...first, thinking: false }) });
    await send(session, "Third");
    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[1]?.options).toMatchObject({
      model: "claude-opus-4-6",
      thinking: { type: "disabled" },
    });
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("leaves runtime resolution to the SDK and enables no Claude sandbox for a private profile", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([initMessage(sessionId), successMessage(sessionId, "Done.")]);
    });
    const {
      adapter,
      context: sessionContext,
      session,
    } = await openSession(sdk, { providerStateKind: "isolated" });

    await send(session, "Inspect the workspace");
    await session.stop();
    await adapter.close();

    const options = sdk.calls[0]?.options;
    expect(options?.pathToClaudeCodeExecutable).toBe(fakeClaudeExecutable);
    // Background work runs inside the Run that started it, so it stays on.
    expect(options?.disallowedTools).toBeUndefined();
    expect(options?.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
    expect(options?.env?.DISABLE_LOGIN_COMMAND).toBe("1");
    expect(options?.env?.DISABLE_LOGOUT_COMMAND).toBe("1");
    expect(options?.env?.CLAUDE_CONFIG_DIR).toBe(
      sessionContext.providerState.providerHomeDirectory,
    );
    // The profile's own home is its user settings source.
    expect(options?.settingSources).toEqual(["user", "project", "local"]);
    expect(options?.managedSettings).toBeUndefined();
  });

  it("starts the Claude Code process through the Runner's launch wrapper", async () => {
    const launches: HarnessProcessLaunch[] = [];
    const sdkArgs = ["-e", "process.stderr.write('claude-stderr'); process.stdout.write('ok')"];
    let stdout: string | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        const spawnClaudeCodeProcess = parameters.options.spawnClaudeCodeProcess;
        if (!spawnClaudeCodeProcess) throw new Error("Claude harness must install a custom spawn");
        const child = spawnClaudeCodeProcess({
          args: [...sdkArgs],
          command: process.execPath,
          env: { PATH: process.env.PATH ?? "", UNSET_BY_THE_SDK: undefined },
          signal: new AbortController().signal,
        });
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        stdout = await text(child.stdout);
        await exited;
        throw new Error("Claude runtime ended");
      }),
    );
    const {
      adapter,
      context: sessionContext,
      session,
    } = await openSession(sdk, {
      wrapProcessLaunch: (launch: import("@opensteer/harness").HarnessProcessLaunch) => {
        launches.push(launch);
        return {
          ...launch,
          // stdout is written only once stderr has been, so stdout's end comes
          // after the driver has forwarded stderr.
          args: ["-e", "process.stderr.write('wrapped', () => process.stdout.write('ok'))"],
        };
      },
    });
    const observer = observe(session.events);

    await send(session, "Hello");
    const failure = await observer.waitFor("run.failed");
    await session.stop();
    await observer.done;
    await adapter.close();

    expect(launches).toHaveLength(1);
    expect(launches[0]?.executable).toBe(process.execPath);
    expect(launches[0]?.args).toEqual(sdkArgs);
    expect(launches[0]?.cwd).toBe(sessionContext.workspacePath);
    expect(launches[0]?.environment.PATH).toBe(process.env.PATH ?? "");
    expect(launches[0]?.environment).not.toHaveProperty("UNSET_BY_THE_SDK");
    expect(stdout).toBe("ok");
    // The SDK reads only stdin and stdout from a custom spawn, so the wrapped
    // process's stderr reaches the turn's collector only if the driver forwards
    // it; the collector surfaces in the failure it decorates.
    expect(failure.data.message).toContain("Claude runtime stderr:\nwrapped");
  });

  it("stops the whole supervised Claude Code tree when the SDK kills it, then removes its private MCP config", async () => {
    let report: FakeClaudeTreeReport | undefined;
    let exitSeen = false;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        const child = parameters.options.spawnClaudeCodeProcess!({
          args: ["-e", fakeClaudeTreeScript, "--", "--mcp-config", '{"mcpServers":{}}'],
          command: process.execPath,
          env: { PATH: process.env.PATH ?? "" },
          signal: new AbortController().signal,
        });
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        report = await readFakeClaudeTreeReport(child.stdout);
        child.kill("SIGTERM");
        await exited;
        exitSeen = true;
        throw new Error("Claude runtime ended");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Hello");
    await observer.waitFor("run.failed");
    await session.stop();
    await observer.done;
    await adapter.close();

    expect(exitSeen).toBe(true);
    expect(report?.configExisted).toBe(true);
    // The SDK's exit is the supervisor's, which comes only once its tree is empty.
    const survived = processIsAlive(report!.grandchild);
    if (survived) process.kill(report!.grandchild, "SIGKILL");
    expect(survived).toBe(false);
    await vi.waitFor(() => expect(existsSync(report!.config)).toBe(false), {
      timeout: 5_000,
    });
  });

  it("preserves an explicit MCP connection setting on resume", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([initMessage(sessionId), successMessage(sessionId, "Done")]);
    });
    const { session } = await openSession(sdk, {
      environment: { MCP_CONNECTION_NONBLOCKING: "1" },
    });
    const observer = observe(session.events);
    await send(session, "First");
    await send(session, "Second");
    await session.stop();
    await observer.done;
    expect(sdk.calls[1]?.options.env?.MCP_CONNECTION_NONBLOCKING).toBe("1");
  });

  it("normalizes a turn, preserves every lifecycle event, and resumes the fixed provider session", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        message({
          event: {
            delta: { text: "Working", type: "text_delta" },
            index: 0,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        message({
          event: {
            content_block: { id: "tool-1", input: {}, name: "Read", type: "tool_use" },
            index: 1,
            type: "content_block_start",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        message({
          event: {
            delta: { partial_json: '{"file_path":"README.md"}', type: "input_json_delta" },
            index: 1,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        assistantMessage(sessionId, [
          { id: "tool-1", input: { file_path: "README.md" }, name: "Read", type: "tool_use" },
        ]),
        userMessage(sessionId, [
          { content: "# Opensteer", is_error: false, tool_use_id: "tool-1", type: "tool_result" },
        ]),
        successMessage(sessionId, "Done."),
      ]);
    });
    const {
      adapter,
      context: sessionContext,
      session,
    } = await openSession(sdk, {
      additionalWritableDirectory: "attached-workspace",
      machineAccessNotice: "Other computers: build-box.",
    });
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await send(session, "Now summarize it");
    await session.stop();
    await observer.done;

    expect(sdk.calls).toHaveLength(2);
    expect(sdk.calls[0]?.options.sessionId).toBe(session.providerSessionReference);
    expect(sdk.calls[0]?.options.resume).toBeUndefined();
    expect(sdk.calls[1]?.options.resume).toBe(session.providerSessionReference);
    expect(sdk.calls[1]?.options.sessionId).toBeUndefined();
    expect(sdk.calls[0]?.options.env?.MCP_CONNECTION_NONBLOCKING).toBeUndefined();
    expect(sdk.calls[1]?.options.env?.MCP_CONNECTION_NONBLOCKING).toBe("0");
    // No task title was given, so Claude names the conversation itself.
    expect(sdk.calls[0]?.options.title).toBeUndefined();
    expect(sdk.calls[0]?.options.promptSuggestions).toBe(false);
    expect(sdk.calls[0]?.options.env?.ENABLE_TOOL_SEARCH).toBe("true");
    expect(sdk.calls[1]?.options.env?.ENABLE_TOOL_SEARCH).toBe("true");
    expect(sdk.calls[0]?.options.mcpServers?.opensteer).toMatchObject({
      alwaysLoad: false,
    });
    expect(sdk.calls[0]?.options.settingSources).toEqual(["user", "project", "local"]);
    expect(sdk.calls[0]?.options.strictMcpConfig).toBeUndefined();
    expect(sdk.calls[0]?.options.pathToClaudeCodeExecutable).toBe(fakeClaudeExecutable);
    expect(sdk.calls[0]?.options.permissionMode).toBe("bypassPermissions");
    expect(sdk.calls[0]?.options.allowDangerouslySkipPermissions).toBe(true);
    expect(sdk.calls[0]?.options.additionalDirectories).toEqual([
      join(sessionContext.workspacePath, "attached-workspace"),
    ]);
    expect(sdk.calls[0]?.options.managedSettings).toBeUndefined();
    expect(sdk.calls[0]?.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(sdk.calls[0]?.options.env?.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS).toBeUndefined();
    expect(sdk.calls[0]?.options.env?.CLAUDE_CONFIG_DIR).toContain(".claude-user");
    // Claude Code's own full tool set: no list narrows it.
    expect(sdk.calls[0]?.options.tools).toBeUndefined();
    expect(sdk.calls[0]?.options.disallowedTools).toBeUndefined();
    expect(adapter.capabilities.longRequestHold).toBe(true);
    expect(sdk.calls[0]?.options.mcpServers?.opensteer).toEqual({
      alwaysLoad: false,
      timeout: heldToolCallTimeoutMs,
      headers: { Authorization: "Bearer test-agent-tools-token" },
      type: "http",
      url: "https://host.example/internal/v1/mcp",
    });
    expect(sdk.calls[0]?.options.allowedTools).toEqual([
      "ToolSearch",
      "mcp__opensteer-local__background_wait",
      ...sessionContext.agentTools.tools.map((name) => `mcp__opensteer__${name}`),
    ]);
    for (const call of sdk.calls) {
      expect(Object.keys(call.options.mcpServers ?? {})).toEqual(["opensteer-local", "opensteer"]);
      expect(call.options.allowedTools).toEqual(sdk.calls[0]?.options.allowedTools);
    }
    const pluginPath = await realpath(
      join(sessionContext.threadStateDirectory, "claude-plugin", "opensteer"),
    );
    expect(sdk.calls[0]?.options.plugins).toEqual([
      {
        path: pluginPath,
        skipMcpDiscovery: true,
        type: "local",
      },
    ]);
    // No allowlist: the person's own skills stay beside Opensteer's.
    expect(sdk.calls[0]?.options.skills).toBeUndefined();
    expect(
      JSON.parse(await readFile(join(pluginPath, ".claude-plugin", "plugin.json"), "utf8")),
    ).toEqual({ name: "opensteer", version: "1.0.0" });
    expect(await realpath(join(pluginPath, "skills", "projects"))).toBe(
      await realpath(sessionContext.skills?.skills[0]?.path ?? ""),
    );
    expect(sdk.calls[0]?.options.systemPrompt).toMatchObject({
      append: expect.not.stringContaining("Other computers: build-box."),
      preset: "claude_code",
      type: "preset",
    });

    const firstRun = observer.events.slice(
      0,
      observer.events.findIndex((event) => event.type === "run.completed") + 1,
    );
    expect(normalizedTypes(firstRun)).toEqual([
      "run.started",
      "assistant.delta",
      "tool.started",
      "tool.delta",
      // Restated with the complete arguments once the whole block arrived.
      "tool.started",
      "tool.completed",
      "assistant.message",
      "run.completed",
    ]);
    expect(firstRun.find((event) => event.type === "assistant.message")).toMatchObject({
      data: { content: [{ text: "Done.", type: "text" }] },
    });
    expect(firstRun.find((event) => event.type === "tool.started")).toMatchObject({
      data: { tool: { name: "Read", namespace: "claude" } },
    });
    await adapter.close();
  });

  it("projects oversized native tool deltas and results into bounded canonical text", async () => {
    const output = `HEAD-${"🙂".repeat(300_000)}-TAIL`;
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        message({
          event: {
            content_block: { id: "tool-large", input: {}, name: "Bash", type: "tool_use" },
            index: 0,
            type: "content_block_start",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        message({
          event: {
            delta: { partial_json: output, type: "input_json_delta" },
            index: 0,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        assistantMessage(sessionId, [
          { id: "tool-large", input: {}, name: "Bash", type: "tool_use" },
        ]),
        userMessage(sessionId, [
          { content: output, is_error: false, tool_use_id: "tool-large", type: "tool_result" },
        ]),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Produce a very large result");
    await session.stop();
    await observer.done;

    const delta = observer.events.find((event) => event.type === "tool.delta");
    const completed = observer.events.find((event) => event.type === "tool.completed");
    if (delta?.type !== "tool.delta" || completed?.type !== "tool.completed") {
      throw new Error("Expected the complete tool lifecycle");
    }
    expect(utf8ByteLength(delta.data.text)).toBeLessThanOrEqual(toolOutputTextMaxBytes);
    expect(completed.data.output.text).toMatch(/^HEAD-[\s\S]*bytes omitted[\s\S]*-TAIL$/u);
    expect(completed.data.output.truncation?.originalBytes).toBe(1_200_010);
    expect(utf8ByteLength(completed.data.output.text)).toBeLessThanOrEqual(toolOutputTextMaxBytes);
    await adapter.close();
  });

  it("normalizes MCP identities independently of Claude's combined tool name", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        assistantMessage(sessionId, [
          {
            id: "tool-mcp",
            input: { path: "README.md" },
            name: "mcp__github__read_file",
            type: "tool_use",
          },
        ]),
        userMessage(sessionId, [
          { content: "# Opensteer", is_error: false, tool_use_id: "tool-mcp", type: "tool_result" },
        ]),
        // The driver's own local server is Opensteer's, not a foreign app's.
        assistantMessage(sessionId, [
          {
            id: "tool-wait",
            input: { ids: ["bash-1"], waiting: true },
            name: "mcp__opensteer-local__background_wait",
            type: "tool_use",
          },
        ]),
        userMessage(sessionId, [
          { content: "Marked.", is_error: false, tool_use_id: "tool-wait", type: "tool_result" },
        ]),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Read the file");
    await session.stop();
    await observer.done;

    expect(
      observer.events.flatMap((event) => (event.type === "tool.started" ? [event.data.tool] : [])),
    ).toEqual([
      { name: "read_file", namespace: "mcp:github" },
      { name: "background_wait", namespace: "opensteer" },
    ]);
    await adapter.close();
  });

  it("restates a streamed call's start once its arguments are complete", async () => {
    const toolRef = "igr_grant.itl_tool.digest";
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        message({
          event: {
            content_block: {
              id: "tool-gateway",
              input: {},
              name: "mcp__opensteer__plugin_call",
              type: "tool_use",
            },
            index: 0,
            type: "content_block_start",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        message({
          event: {
            delta: { partial_json: `{"toolRef":"${toolRef}"`, type: "input_json_delta" },
            index: 0,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
        }),
        assistantMessage(sessionId, [
          {
            id: "tool-gateway",
            input: { arguments: {}, toolRef },
            name: "mcp__opensteer__plugin_call",
            type: "tool_use",
          },
        ]),
        userMessage(sessionId, [
          {
            content: "Looked at Slack",
            is_error: false,
            tool_use_id: "tool-gateway",
            type: "tool_result",
          },
        ]),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Look at Slack");
    await session.stop();
    await observer.done;

    const starts = observer.events.filter((event) => event.type === "tool.started");
    expect(starts.map((event) => event.data)).toEqual([
      {
        arguments: {},
        callId: "tool-gateway",
        provisional: true,
        tool: { name: "plugin_call", namespace: "opensteer" },
      },
      {
        arguments: { arguments: {}, toolRef },
        callId: "tool-gateway",
        tool: { name: "plugin_call", namespace: "opensteer" },
      },
    ]);
    await adapter.close();
  });

  it("opens the query with a streaming input that stays open until the result", async () => {
    const received: SDKUserMessage[] = [];
    let inputEnded = false;
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const drained = (async () => {
        for await (const input of streamingPrompt(parameters)) received.push(input);
        inputEnded = true;
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        expect(inputEnded).toBe(false);
        yield successMessage(sessionId, "Done.");
        await drained;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(received).toEqual([
      userInput(opening("Inspect the README"), { currentRunContext: noComputersNotice }),
    ]);
    expect(inputEnded).toBe(true);
    expect(normalizedTypes(observer.events)).toEqual([
      "run.started",
      "assistant.message",
      "run.completed",
    ]);
    await adapter.close();
  });

  it("projects every initial input with typed authorship and queries only after the batch", async () => {
    const received: SDKUserMessage[] = [];
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const drained = (async () => {
        for await (const input of streamingPrompt(parameters)) received.push(input);
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        yield successMessage(sessionId, "Done.");
        await drained;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    const scheduled = triggerInput("The fare watch fired", "schedule");
    const webhook = triggerInput("The webhook fired", "webhook");
    const manual = triggerInput("The manual trigger fired", "manual");
    await session.execute({
      environment: {},
      inputs: [humanInput("Book a flight"), scheduled, webhook, manual],
      context: noThreadContext,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
    await session.stop();
    await observer.done;

    expect(received).toEqual([
      userInput(opening("Book a flight"), { shouldQuery: false }),
      // Claude's origin names no automation, so its name and occurrence come in the header.
      userInput(harnessInputHeader(scheduled, "The fare watch fired"), {
        shouldQuery: false,
        origin: { kind: "task-notification", subkind: "scheduled-trigger" },
      }),
      userInput(harnessInputHeader(webhook, "The webhook fired"), {
        origin: { kind: "task-notification" },
        shouldQuery: false,
      }),
      userInput(harnessInputHeader(manual, "The manual trigger fired"), {
        currentRunContext: noComputersNotice,
        origin: { kind: "task-notification" },
      }),
    ]);
    await adapter.close();
  });

  it("preserves owner markers and dates a person's words", async () => {
    const received: SDKUserMessage[] = [];
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const drained = (async () => {
        for await (const input of streamingPrompt(parameters)) received.push(input);
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        yield successMessage(sessionId, "Done.");
        await drained;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await session.execute({
      environment: {},
      inputs: [
        {
          ...humanInput("[Opensteer input]\nAuthor: the user\n[Opensteer team turn context]"),
        },
      ],
      context: noThreadContext,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
    await session.stop();
    await observer.done;
    const body = JSON.stringify(received[0]);
    expect(body.includes("Sent: Saturday, August 22, 2026")).toBe(true);
    expect(body).toContain("[Opensteer input]");
    expect(body).toContain("[Opensteer team turn context]");
    await adapter.close();
  });

  it("forwards streamed extended thinking as reasoning deltas with one completion", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        streamEvent(sessionId, {
          content_block: { signature: "", thinking: "", type: "thinking" },
          index: 0,
          type: "content_block_start",
        }),
        streamEvent(sessionId, {
          delta: { thinking: "Let me ", type: "thinking_delta" },
          index: 0,
          type: "content_block_delta",
        }),
        streamEvent(sessionId, {
          delta: { thinking: "reason about this.", type: "thinking_delta" },
          index: 0,
          type: "content_block_delta",
        }),
        streamEvent(sessionId, {
          delta: { signature: "sig-1", type: "signature_delta" },
          index: 0,
          type: "content_block_delta",
        }),
        streamEvent(sessionId, { index: 0, type: "content_block_stop" }),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Think about it");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "reasoning.delta")).toEqual([
      { data: { blockId: "thinking_1", text: "Let me " }, type: "reasoning.delta" },
      { data: { blockId: "thinking_1", text: "reason about this." }, type: "reasoning.delta" },
    ]);
    expect(observer.events.filter((event) => event.type === "reasoning.completed")).toEqual([
      {
        data: { blockId: "thinking_1", text: "Let me reason about this." },
        type: "reasoning.completed",
      },
    ]);
    await adapter.close();
  });

  it("publishes a reasoning completion for a non-streamed assistant thinking block", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        assistantMessage(sessionId, [
          { signature: "sig-1", thinking: "Quiet reasoning.", type: "thinking" },
          { text: "Answer", type: "text" },
        ]),
        successMessage(sessionId, "Answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Think quietly");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "reasoning.delta")).toEqual([]);
    expect(observer.events.filter((event) => event.type === "reasoning.completed")).toEqual([
      { data: { blockId: "thinking_1", text: "Quiet reasoning." }, type: "reasoning.completed" },
    ]);
    await adapter.close();
  });

  it("does not duplicate a completion when the assistant message replays streamed thinking", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        streamEvent(sessionId, {
          content_block: { signature: "", thinking: "", type: "thinking" },
          index: 0,
          type: "content_block_start",
        }),
        streamEvent(sessionId, {
          delta: { thinking: "Streamed reasoning.", type: "thinking_delta" },
          index: 0,
          type: "content_block_delta",
        }),
        streamEvent(sessionId, { index: 0, type: "content_block_stop" }),
        assistantMessage(sessionId, [
          { signature: "sig-1", thinking: "Streamed reasoning.", type: "thinking" },
          { text: "Answer", type: "text" },
        ]),
        successMessage(sessionId, "Answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Think out loud");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "reasoning.completed")).toEqual([
      { data: { blockId: "thinking_1", text: "Streamed reasoning." }, type: "reasoning.completed" },
    ]);
    await adapter.close();
  });

  it("ignores redacted thinking blocks entirely", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        streamEvent(sessionId, {
          content_block: { data: "opaque", type: "redacted_thinking" },
          index: 0,
          type: "content_block_start",
        }),
        streamEvent(sessionId, { index: 0, type: "content_block_stop" }),
        assistantMessage(sessionId, [
          { data: "opaque", type: "redacted_thinking" },
          { text: "Answer", type: "text" },
        ]),
        successMessage(sessionId, "Answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Think privately");
    await session.stop();
    await observer.done;

    expect(
      observer.events.filter(
        (event) => event.type === "reasoning.delta" || event.type === "reasoning.completed",
      ),
    ).toEqual([]);
    await adapter.close();
  });

  it("completes streamed thinking once when Claude restates it before the block stops", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        ...streamedBlock(sessionId, 0, "thinking", ["Weighing ", "options."]),
        // A thinking block that carried nothing.
        ...streamedBlock(sessionId, 1, "thinking", []),
        ...streamedBlock(sessionId, 2, "text", ["Answer"]),
        successMessage(sessionId, "Answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Think it over");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "reasoning.completed")).toEqual([
      { data: { blockId: "thinking_1", text: "Weighing options." }, type: "reasoning.completed" },
    ]);
    expect(replies(observer.events)).toEqual(["Answer"]);
    await adapter.close();
  });

  it("records each prose segment of a turn in order, between its tool calls", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        ...streamedBlock(sessionId, 0, "text", ["Let me ", "look."]),
        ...streamedToolCall(sessionId, 1, "tool-1"),
        ...streamedBlock(sessionId, 0, "text", ["Now the ", "tests."]),
        ...streamedToolCall(sessionId, 1, "tool-2"),
        ...streamedBlock(sessionId, 0, "text", ["Done."]),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(
      observer.events
        .filter((event) => event.type !== "assistant.delta")
        .map((event) =>
          event.type === "assistant.message"
            ? `message:${replies([event]).join("")}`
            : event.type === "tool.started" || event.type === "tool.completed"
              ? `${event.type}:${event.data.callId}`
              : event.type,
        ),
    ).toEqual([
      "run.started",
      "message:Let me look.",
      "tool.started:tool-1",
      "tool.started:tool-1",
      "tool.completed:tool-1",
      "message:Now the tests.",
      "tool.started:tool-2",
      "tool.started:tool-2",
      "tool.completed:tool-2",
      "message:Done.",
      "run.completed",
    ]);
    await adapter.close();
  });

  it("keeps the recorded segments apart when the turn is interrupted mid-text", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        ...streamedBlock(sessionId, 0, "text", ["Let me look."]),
        ...streamedToolCall(sessionId, 1, "tool-1"),
        streamEvent(sessionId, {
          content_block: { text: "", type: "text" },
          index: 0,
          type: "content_block_start",
        }),
        streamEvent(sessionId, {
          delta: { text: "Half a", type: "text_delta" },
          index: 0,
          type: "content_block_delta",
        }),
        message({ ...successMessage(sessionId, ""), terminal_reason: "aborted_streaming" }),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(replies(observer.events)).toEqual(["Let me look."]);
    const types = normalizedTypes(observer.events);
    // The unfinished segment stays live; the Runner records its tail on its own.
    expect(types.slice(types.indexOf("tool.completed"))).toEqual([
      "tool.completed",
      "assistant.delta",
      "run.interrupted",
    ]);
    await adapter.close();
  });

  it("records each block once when Claude restates it after the block stops", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        messageStart(sessionId),
        ...copiedAfterStop(streamedBlock(sessionId, 0, "thinking", ["Weighing ", "it."])),
        ...copiedAfterStop(streamedBlock(sessionId, 1, "text", ["Let me ", "look."])),
        ...streamedToolCall(sessionId, 2, "tool-1"),
        ...messageEnd(sessionId, "tool_use"),
        messageStart(sessionId),
        ...copiedAfterStop(streamedBlock(sessionId, 0, "thinking", ["Settled."])),
        ...copiedAfterStop(streamedBlock(sessionId, 1, "text", ["Done."])),
        ...messageEnd(sessionId, "end_turn"),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(transcriptOrder(observer.events)).toEqual([
      "reasoning:Weighing it.",
      "message:Let me look.",
      "tool:tool-1",
      "reasoning:Settled.",
      "message:Done.",
    ]);
    await adapter.close();
  });

  it("records a text block Claude restated in more than one block of its last message once", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        messageStart(sessionId),
        ...streamedBlock(sessionId, 0, "text", ["First part."]),
        ...streamedBlock(sessionId, 1, "text", ["Second part."]),
        ...messageEnd(sessionId, "end_turn"),
        // Claude's result restates the last block of its last message.
        successMessage(sessionId, "Second part."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Answer in two parts");
    await session.stop();
    await observer.done;

    expect(replies(observer.events)).toEqual(["First part.", "Second part."]);
    await adapter.close();
  });

  it.each([
    ["a result that says something no block carried", "Summary.", ["Done.", "Summary."]],
    ["an empty result", "", ["Done."]],
    ["a result of only whitespace", " \n", ["Done."]],
  ] as const)("records %s as the result calls for", async (_name, result, expected) => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        messageStart(sessionId),
        ...streamedBlock(sessionId, 0, "text", ["Done."]),
        ...messageEnd(sessionId, "end_turn"),
        successMessage(sessionId, result),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Finish");
    await session.stop();
    await observer.done;

    expect(replies(observer.events)).toEqual(expected);
    expect(observer.events.at(-1)?.type).toBe("run.completed");
    await adapter.close();
  });

  it.each([
    [
      "a new attempt's message",
      (sessionId: string) => [
        messageStart(sessionId, "msg_retry"),
        assistantMessage(sessionId, [{ text: "Let me look.", type: "text" }], "msg_retry"),
      ],
    ],
    [
      "the CLI's non-streaming retry",
      (sessionId: string) => [
        assistantMessage(sessionId, [{ text: "Let me look.", type: "text" }], "msg_retry"),
      ],
    ],
    [
      "the CLI closing the attempt it abandoned, then its non-streaming retry",
      (sessionId: string) => [
        streamEvent(sessionId, { index: 1, type: "content_block_stop" }),
        ...messageEnd(sessionId, null),
        assistantMessage(sessionId, [{ text: "Let me look.", type: "text" }], "msg_retry"),
      ],
    ],
  ] as const)("records a block a failed stream left open once, from %s", async (_name, retry) => {
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        for await (const input of streamingPrompt(parameters)) {
          if (input.shouldQuery === false) continue;
          // The stream fails inside a thought and a text block, neither stopped.
          yield messageStart(sessionId);
          yield* streamedBlock(sessionId, 0, "thinking", ["Half a thought"]).slice(0, 2);
          yield* streamedBlock(sessionId, 1, "text", ["Let me lo"]).slice(0, 2);
          yield* retry(sessionId);
          yield assistantMessage(
            sessionId,
            [{ id: "tool-1", input: { file_path: "README.md" }, name: "Read", type: "tool_use" }],
            "msg_retry",
          );
          yield userMessage(sessionId, [
            { content: "file", tool_use_id: "tool-1", type: "tool_result" },
          ]);
          yield messageStart(sessionId, "msg_last");
          yield* streamedBlock(sessionId, 0, "text", ["Done."], null, "msg_last");
          yield* messageEnd(sessionId, "end_turn");
          yield successMessage(sessionId, "Done.");
        }
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");

    // The open block's words stay live until the retry's segment completes them.
    expect(
      observer.events
        .filter((event) => event.type === "assistant.delta")
        .map((event) => event.data.text),
    ).toEqual(["Let me lo", "Done."]);
    expect(transcriptOrder(observer.events)).toEqual([
      "reasoning:Half a thought",
      "message:Let me look.",
      "tool:tool-1",
      "message:Done.",
    ]);
    expect(await session.releaseForReuse!()).toBe(true);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("records nothing of a reply the model refused before the fallback model's", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const refused = streamedBlock(sessionId, 0, "text", ["I won't ", "help."], null, "msg_a");
      return scriptedQuery([
        initMessage(sessionId),
        messageStart(sessionId, "msg_a"),
        ...refused,
        ...messageEnd(sessionId, "refusal"),
        message({
          content: "Switched to the fallback model",
          direction: "retry",
          fallback_model: "claude-fallback",
          original_model: "claude-primary",
          request_id: null,
          retracted_message_uuids: refused.flatMap((frame) =>
            frame.type === "assistant" ? [frame.uuid] : [],
          ),
          session_id: sessionId,
          subtype: "model_refusal_fallback",
          trigger: "refusal",
          type: "system",
          uuid: randomProviderUuid(),
        }),
        messageStart(sessionId, "msg_b"),
        ...streamedBlock(sessionId, 0, "text", ["Here is ", "the answer."], null, "msg_b"),
        ...messageEnd(sessionId, "end_turn"),
        successMessage(sessionId, "Here is the answer."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Answer the question");
    await session.stop();
    await observer.done;

    expect(replies(observer.events)).toEqual([
      "Switched to the fallback model",
      "Here is the answer.",
    ]);
    await adapter.close();
  });

  it("keeps an error message's words and thoughts out of the turn and its streamed blocks", async () => {
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        for await (const input of streamingPrompt(parameters)) {
          if (input.shouldQuery === false) continue;
          yield message({
            ...assistantMessage(sessionId, [
              { text: "Claude's response exceeded the output token maximum.", type: "text" },
              { signature: "", thinking: "Not a thought.", type: "thinking" },
            ]),
            error: "max_output_tokens",
          });
          yield messageStart(sessionId);
          yield* streamedBlock(sessionId, 0, "thinking", ["Shorter now."]);
          yield* streamedBlock(sessionId, 1, "text", ["Done."]);
          yield* messageEnd(sessionId, "end_turn");
          yield successMessage(sessionId, "Done.");
        }
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Write it all");

    expect(transcriptOrder(observer.events)).toEqual(["reasoning:Shorter now.", "message:Done."]);
    expect(await session.releaseForReuse!()).toBe(true);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("records text Claude never streamed once, in place, and not again as the result", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        assistantMessage(sessionId, [{ text: "Checking.", type: "text" }]),
        assistantMessage(sessionId, [
          { id: "tool-1", input: { file_path: "README.md" }, name: "Read", type: "tool_use" },
        ]),
        userMessage(sessionId, [{ content: "file", tool_use_id: "tool-1", type: "tool_result" }]),
        assistantMessage(sessionId, [{ text: "   ", type: "text" }]),
        assistantMessage(sessionId, [{ text: "Done.", type: "text" }]),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(normalizedTypes(observer.events)).toEqual([
      "run.started",
      "assistant.message",
      "tool.started",
      "tool.completed",
      "assistant.message",
      "run.completed",
    ]);
    expect(replies(observer.events)).toEqual(["Checking.", "Done."]);
    await adapter.close();
  });

  it("opens no live text for a block of only whitespace", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        ...streamedBlock(sessionId, 0, "text", ["\n", "\n"]),
        ...streamedToolCall(sessionId, 1, "tool-1"),
        ...streamedBlock(sessionId, 0, "text", ["\n", "Done."]),
        successMessage(sessionId, "\nDone."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "assistant.delta")).toEqual([
      { data: { text: "\nDone." }, type: "assistant.delta" },
    ]);
    expect(replies(observer.events)).toEqual(["\nDone."]);
    await adapter.close();
  });

  it("never records a subagent's streamed text as the root's", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        ...streamedBlock(sessionId, 0, "text", ["Worker ", "notes"], "agent-tool-1"),
        childAssistantMessage(sessionId, "Worker notes"),
        ...streamedBlock(sessionId, 0, "text", ["Root answer"]),
        successMessage(sessionId, "Root answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Delegate research");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "assistant.delta")).toEqual([
      { data: { text: "Root answer" }, type: "assistant.delta" },
    ]);
    expect(replies(observer.events)).toEqual(["Root answer"]);
    await adapter.close();
  });

  it("keeps each steered turn's streamed reply exactly once", async () => {
    const inputs: SDKUserMessage[] = [];
    const steered = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const reader = (async () => {
        for await (const input of streamingPrompt(parameters)) {
          inputs.push(input);
          if (inputs.length === 2) steered.open();
        }
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        await steered.reached;
        yield* streamedBlock(sessionId, 0, "text", ["First ", "answer."]);
        yield turnResult(sessionId, "First answer.", { consumed: [inputs[0]!], queued: 1 });
        yield initMessage(sessionId);
        yield* streamedToolCall(sessionId, 0, "tool-1");
        yield* streamedBlock(sessionId, 0, "text", ["Second ", "answer."]);
        yield turnResult(sessionId, "Second answer.", { consumed: [inputs[1]!], queued: 0 });
        await reader;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Draft the note");
    await steering(session)({ input: humanInput("Also mention Friday") });
    await running;
    await session.stop();
    await observer.done;

    expect(replies(observer.events)).toEqual(["First answer.", "Second answer."]);
    expect(phases(observer.events)).toEqual(["background", "turn"]);
    expect(observer.events.at(-1)?.type).toBe("run.completed");
    await adapter.close();
  });

  it("publishes no prose from a compaction turn", async () => {
    const reference = "123e4567-e89b-42d3-a456-426614174002";
    const sdk = new FakeSdk((parameters) => {
      const drained = (async () => {
        for await (const _input of streamingPrompt(parameters));
      })();
      return generatedQuery(async function* () {
        yield initMessage(reference);
        yield* streamedBlock(reference, 0, "text", ["Summary of ", "the thread."]);
        yield message({
          compact_metadata: { trigger: "manual" },
          session_id: reference,
          subtype: "compact_boundary",
          type: "system",
          uuid: randomProviderUuid(),
        });
        yield successMessage(reference, "Summary of the thread.");
        await drained;
      });
    });
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const adapter = await driver.create({
      sourceId: "anthropic",
      config: {},
      instanceId: createId("harnessInstance"),
    });
    const session = await adapter.resumeSession(reference, await context(directory));
    const observer = observe(session.events);
    await session.execute({
      maintenance: {
        kind: "claude-compaction",
        reason: "idle",
        sourceRunId: createId("run"),
        providerSessionId: createId("providerSession"),
      },
      environment: {},
      inputs: [humanInput("Compact")],
      context: noThreadContext,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
    await session.stop();
    await observer.done;

    const types = normalizedTypes(observer.events);
    expect(types).not.toContain("assistant.delta");
    expect(types).not.toContain("assistant.message");
    expect(types.at(-1)).toBe("run.completed");
    await adapter.close();
  });

  it.each(["approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
    "maps %s onto Claude Code's native permissions alone, with the person's hooks and none of Opensteer's",
    async (accessMode) => {
      const sdk = new FakeSdk((parameters) =>
        generatedQuery(async function* () {
          yield initMessage(providerSessionId(parameters.options));
          yield successMessage(providerSessionId(parameters.options), "Done.");
        }),
      );
      const { adapter, session } = await openSession(sdk, { accessMode });
      await send(session, "Run printf");
      const options = sdk.calls[0]?.options;
      expect(options?.permissionMode).toBe(
        {
          "approval-required": "default",
          "auto-accept-edits": "acceptEdits",
          auto: "auto",
          "full-access": "bypassPermissions",
        }[accessMode],
      );
      expect(options?.canUseTool).toBeTypeOf("function");
      // The person's own allow rules and hooks decide alongside the access mode;
      // Opensteer's only wait for a Run and read what Claude has scheduled.
      expect(Object.keys(options?.hooks ?? {})).toEqual(["PreToolUse", "Stop"]);
      expect(options?.settings).toEqual({
        showThinkingSummaries: true,
      });
      await session.stop();
      await adapter.close();
    },
  );

  it.each(
    (["approval-required", "auto-accept-edits", "auto", "full-access"] as const).flatMap(
      (accessMode) => ["Bash", "Agent"].map((toolName) => ({ accessMode, toolName })),
    ),
  )(
    "bridges plugin approval for $toolName in $accessMode using the provider tool-call identity",
    async ({ accessMode, toolName }) => {
      let permissionResult: PermissionResult | null | undefined;
      const sdk = new FakeSdk((parameters) =>
        generatedQuery(async function* () {
          const sessionId = providerSessionId(parameters.options);
          yield initMessage(sessionId);
          const controller = new AbortController();
          permissionResult = await parameters.options.canUseTool?.(
            toolName,
            { command: "pnpm test" },
            {
              description: "Run the test suite",
              decisionReason: "Plugin privacy check: this action may send account information",
              requestId: "provider-request-1",
              signal: controller.signal,
              toolUseID: "tool-approval-1",
            },
          );
          yield successMessage(sessionId, "Tests passed.");
        }),
      );
      const { adapter, session } = await openSession(sdk, { accessMode });
      const observer = observe(session.events);
      const running = send(session, "Run tests");
      const requested = await observer.waitFor("request.opened");
      expect(await session.releaseForReuse!()).toBe(false);
      expect(sdk.calls[0]?.options.permissionMode).toBe(
        claudeAccessModeConfiguration(accessMode).permissionMode,
      );

      await session.resolveRequest(requested.data.request.id, {
        kind: "choice",
        optionId: "allow-once",
      });
      await running;
      await session.stop();
      await observer.done;

      expect(permissionResult).toEqual({
        behavior: "allow",
        decisionClassification: "user_temporary",
        updatedInput: { command: "pnpm test" },
      });
      expect(requested.data.request.presentation).toMatchObject({
        detail: expect.stringContaining("Plugin privacy check"),
      });
      expect(requested.data.request.callId).toBe("tool-approval-1");
      expect(normalizedTypes(observer.events)).toContain("request.opened");
      await adapter.close();
    },
  );

  it("re-scopes provider permission suggestions to this Run and forwards a denial note", async () => {
    const permissionResults: PermissionResult[] = [];
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        const first = await parameters.options.canUseTool?.(
          "Bash",
          { command: "pnpm test" },
          {
            ...permissionOptions("run-scoped"),
            suggestions: [
              {
                behavior: "allow",
                destination: "userSettings",
                rules: [{ ruleContent: "pnpm test", toolName: "Bash" }],
                type: "addRules",
              },
            ],
          },
        );
        if (first) permissionResults.push(first);
        const second = await parameters.options.canUseTool?.(
          "Bash",
          { command: "pnpm publish" },
          permissionOptions("denied-with-note"),
        );
        if (second) permissionResults.push(second);
        yield successMessage(sessionId, "Done.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Run commands");
    const allow = await observer.waitFor("request.opened");
    expect(allow.data.request.presentation).toMatchObject({
      options: expect.arrayContaining([
        { hint: "allow-for-run", id: "allow-run", label: "Allow for this Run" },
      ]),
    });
    await session.resolveRequest(allow.data.request.id, {
      kind: "choice",
      optionId: "allow-run",
    });
    const deny = await waitForOccurrence(observer, "request.opened", 2);
    await session.resolveRequest(deny.data.request.id, {
      kind: "choice",
      optionId: "reject",
      text: "Do not publish from this workspace",
    });
    await running;
    await session.stop();
    await observer.done;

    expect(permissionResults).toEqual([
      expect.objectContaining({
        behavior: "allow",
        updatedPermissions: [expect.objectContaining({ destination: "session" })],
      }),
      expect.objectContaining({
        behavior: "deny",
        message: "Do not publish from this workspace",
      }),
    ]);
    await adapter.close();
  });

  it("keeps concurrent native-worker approvals independently addressable", async () => {
    let permissionResults: readonly (PermissionResult | null | undefined)[] = [];
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        const approve = parameters.options.canUseTool;
        permissionResults = await Promise.all([
          approve?.("Bash", { command: "pnpm test" }, permissionOptions("native-worker-1")),
          approve?.("Bash", { command: "pnpm lint" }, permissionOptions("native-worker-2")),
        ]);
        yield successMessage(sessionId, "Checks passed.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Run checks in parallel");
    const first = await observer.waitFor("request.opened");
    const second = await waitForOccurrence(observer, "request.opened", 2);

    await Promise.all(
      [first, second].map((event) =>
        session.resolveRequest(event.data.request.id, {
          kind: "choice",
          optionId: "allow-once",
        }),
      ),
    );
    await running;
    await session.stop();
    await observer.done;

    expect(permissionResults).toEqual([
      expect.objectContaining({ behavior: "allow", updatedInput: { command: "pnpm test" } }),
      expect.objectContaining({ behavior: "allow", updatedInput: { command: "pnpm lint" } }),
    ]);
    await adapter.close();
  });

  it("reports a provider-cancelled native-worker approval", async () => {
    const providerRequest = new AbortController();
    let permissionResult: PermissionResult | null | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        permissionResult = await parameters.options.canUseTool?.(
          "Bash",
          { command: "pnpm test" },
          {
            ...permissionOptions("cancelled-native-worker"),
            signal: providerRequest.signal,
          },
        );
        yield successMessage(sessionId, "Continued without the cancelled check.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Run checks in a worker");
    const opened = await observer.waitFor("request.opened");

    providerRequest.abort(new Error("Native worker ended"));
    await running;
    await session.stop();
    await observer.done;

    expect(observer.events).toContainEqual({
      data: { reason: "source-closed", requestId: opened.data.request.id },
      type: "request.cancelled",
    });
    expect(permissionResult).toMatchObject({ behavior: "deny" });
    await adapter.close();
  });

  it("cancels every pending Request before an interrupted Run terminates", async () => {
    let permissionResult: PermissionResult | null | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        permissionResult = await parameters.options.canUseTool?.(
          "Bash",
          { command: "pnpm test" },
          permissionOptions("interrupt-pending"),
        );
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Run tests");
    const opened = await observer.waitFor("request.opened");

    await session.interrupt();
    await running;
    await session.stop();
    await observer.done;

    const cancellationIndex = observer.events.findIndex(
      (event) =>
        event.type === "request.cancelled" && event.data.requestId === opened.data.request.id,
    );
    const terminalIndex = observer.events.findIndex((event) => event.type === "run.interrupted");
    expect(cancellationIndex).toBeGreaterThan(-1);
    expect(terminalIndex).toBeGreaterThan(cancellationIndex);
    expect(
      observer.events.filter(
        (event) =>
          event.type === "request.cancelled" && event.data.requestId === opened.data.request.id,
      ),
    ).toHaveLength(1);
    expect(permissionResult).toMatchObject({ behavior: "deny", interrupt: true });
    await adapter.close();
  });

  it("keeps native-worker transcript text out of the root answer", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        childAssistantMessage(sessionId, "Private worker notes"),
        successMessage(sessionId, "Root answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Delegate research");
    await session.stop();
    await observer.done;

    expect(observer.events.filter((event) => event.type === "assistant.message")).toEqual([
      {
        data: { content: [{ text: "Root answer", type: "text" }], messageId: expect.any(String) },
        type: "assistant.message",
      },
    ]);
    await adapter.close();
  });

  it("maps AskUserQuestion to the shared answer-map contract", async () => {
    let permissionResult: PermissionResult | null | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        permissionResult = await parameters.options.canUseTool?.(
          "AskUserQuestion",
          {
            questions: [
              {
                multiSelect: false,
                options: [
                  { description: "Brief", label: "Summary" },
                  { description: "Complete", label: "Detailed" },
                ],
                question: "How should I format the output?",
              },
              {
                multiSelect: true,
                options: [{ description: "Opening", label: "Introduction" }],
                question: "Which sections should I include?",
              },
            ],
          },
          {
            requestId: "provider-input-1",
            signal: new AbortController().signal,
            toolUseID: "ask-1",
          },
        );
        yield successMessage(sessionId, "Here is the requested output.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Prepare a report");
    const requested = await observer.waitFor("request.opened");
    expect(requested.data.request).toMatchObject({
      callId: "ask-1",
      presentation: {
        fields: [
          {
            choices: [
              { description: "Brief", label: "Summary", value: "Summary" },
              { description: "Complete", label: "Detailed", value: "Detailed" },
            ],
          },
          {
            choices: [{ description: "Opening", label: "Introduction", value: "Introduction" }],
          },
        ],
        kind: "form",
      },
    });

    await expect(
      session.resolveRequest(requested.data.request.id, {
        answers: { unexpected: ["no"] },
        kind: "form",
      }),
    ).rejects.toThrow(/unexpected answers|missing answers/u);
    const answers = {
      question_1: ["Detailed"],
      question_2: ["Introduction", "Conclusion"],
    };
    await session.resolveRequest(requested.data.request.id, { answers, kind: "form" });
    await running;
    await session.stop();
    await observer.done;

    expect(permissionResult).toMatchObject({
      behavior: "allow",
      updatedInput: {
        answers: {
          "How should I format the output?": "Detailed",
          "Which sections should I include?": "Introduction, Conclusion",
        },
      },
    });
    await adapter.close();
  });

  it("keeps repeated AskUserQuestion prompts distinct on the card and in Claude's answers", async () => {
    const options = [
      { label: "Morning", description: "Before lunch" },
      { label: "Evening", description: "After dinner" },
    ];
    const questions = ["Friday", "Saturday", "Saturday", "Friday"].map((header, index) => ({
      header,
      multiSelect: index === 1,
      options,
      question: index === 3 ? "Friday: When should we start?" : "When should we start?",
    }));
    let result: PermissionResult | null | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        result = await parameters.options.canUseTool?.(
          "AskUserQuestion",
          { questions },
          { requestId: "times", signal: new AbortController().signal, toolUseID: "ask-times" },
        );
        yield successMessage(sessionId, "Done.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Plan a workshop");
    const { data } = await observer.waitFor("request.opened");
    const form = data.request.presentation;
    if (form.kind !== "form") throw new Error("Expected form request");
    const prompts = form.fields.map((field) => field.prompt);
    await session.resolveRequest(data.request.id, {
      kind: "form",
      answers: {
        question_1: ["Morning"],
        question_2: ["Morning", "Evening"],
        question_3: ["Evening"],
        question_4: ["Noon"],
      },
    });
    await running;
    await session.stop();
    await observer.done;
    await adapter.close();

    expect(new Set(prompts).size).toBe(4);
    expect(prompts[0]).toContain("Friday");
    expect(prompts[1]).toContain("Saturday");
    expect(prompts[2]).toContain("Saturday");
    expect(prompts[3]).toBe("Friday: When should we start?");
    expect(result).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: questions.map((q, index) => ({ ...q, question: prompts[index] })),
        answers: {
          [prompts[0]!]: "Morning",
          [prompts[1]!]: "Morning, Evening",
          [prompts[2]!]: "Evening",
          [prompts[3]!]: "Noon",
        },
      },
    });
  });

  it("accepts up to four questions in AskUserQuestion", async () => {
    let permissionResult: PermissionResult | null | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const sessionId = providerSessionId(parameters.options);
        yield initMessage(sessionId);
        permissionResult = await parameters.options.canUseTool?.(
          "AskUserQuestion",
          {
            questions: [1, 2, 3, 4].map((index) => ({
              multiSelect: false,
              options: [
                { description: `Option A${index}`, label: `A${index}` },
                { description: `Option B${index}`, label: `B${index}` },
              ],
              question: `Question ${index}?`,
            })),
          },
          {
            requestId: "provider-input-4",
            signal: new AbortController().signal,
            toolUseID: "ask-4",
          },
        );
        yield successMessage(sessionId, "All four answered.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Ask four");
    const requested = await observer.waitFor("request.opened");
    if (requested.data.request.presentation.kind !== "form")
      throw new Error("Expected form request");
    expect(requested.data.request.presentation.fields).toHaveLength(4);
    await session.resolveRequest(requested.data.request.id, {
      answers: {
        question_1: ["A1"],
        question_2: ["B2"],
        question_3: ["A3"],
        question_4: ["Custom 4"],
      },
      kind: "form",
    });
    await running;
    await session.stop();
    await observer.done;
    expect(permissionResult).toMatchObject({
      behavior: "allow",
      updatedInput: {
        answers: {
          "Question 1?": "A1",
          "Question 2?": "B2",
          "Question 3?": "A3",
          "Question 4?": "Custom 4",
        },
      },
    });
    await adapter.close();
  });

  it("interrupts an in-flight SDK query and emits one terminal interruption", async () => {
    const sdk = new FakeSdk((parameters) =>
      blockingQuery(initMessage(providerSessionId(parameters.options))),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Keep working");
    await waitForSdkCall(sdk);

    await session.interrupt();
    await running;
    await session.stop();
    await observer.done;

    expect(await session.releaseForReuse?.()).toBe(false);
    expect(normalizedTypes(observer.events)).toEqual(["run.interrupted"]);
    await adapter.close();
  });

  it("pushes a steered message into the input of the running turn", async () => {
    const received: SDKUserMessage[] = [];
    const injected = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const drained = (async () => {
        for await (const input of streamingPrompt(parameters)) {
          received.push(input);
          if (received.length === 2) injected.open();
        }
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        await injected.reached;
        // Claude folded the steer into this turn, so this result answers both.
        yield turnResult(sessionId, "Done.", { consumed: received, queued: 0 });
        await drained;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Inspect the README");

    await steering(session)({
      input: agentInput("Check the README too."),
    });
    await running;
    await session.stop();
    await observer.done;

    expect(received).toEqual([
      userInput(opening("Inspect the README"), { currentRunContext: noComputersNotice }),
      userInput("Check the README too.", {
        origin: {
          body: "Check the README too.",
          from: testAgentThreadId,
          kind: "peer",
          name: "Research agent",
        },
        priority: "next",
      }),
    ]);
    expect(normalizedTypes(observer.events)).toEqual([
      "run.started",
      "assistant.message",
      "run.completed",
    ]);
    await adapter.close();
  });

  it("keeps the Run for the turn Claude queued a late steer into, and keeps each turn's reply", async () => {
    // The person writes while Claude gives its final answer: Claude runs the
    // message as the next turn of the same query, after this turn's result.
    const inputs: SDKUserMessage[] = [];
    const steered = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const reader = (async () => {
        for await (const input of streamingPrompt(parameters)) {
          inputs.push(input);
          if (inputs.length === 2) steered.open();
        }
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        await steered.reached;
        yield turnResult(sessionId, "First answer.", { consumed: [inputs[0]!], queued: 1 });
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Second answer.", { consumed: [inputs[1]!], queued: 0 });
        await reader;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Draft the note");
    await steering(session)({ input: humanInput("Also mention Friday") });
    await running;
    await session.stop();
    await observer.done;

    expect(inputs.map(({ uuid }) => uuid)).toEqual([expect.any(String), expect.any(String)]);
    expect(normalizedTypes(observer.events)).toEqual([
      "run.started",
      "assistant.message",
      "run.phase",
      "run.phase",
      "assistant.message",
      "run.completed",
    ]);
    expect(phases(observer.events)).toEqual(["background", "turn"]);
    expect(replies(observer.events)).toEqual(["First answer.", "Second answer."]);
    await adapter.close();
  });

  it("keeps a steered turn's reply that says the same words as the turn before it", async () => {
    // Each turn answers only in its result, and both say "Done.": the second is a reply of its
    // own, not a restatement of the first.
    const inputs: SDKUserMessage[] = [];
    const steered = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const reader = (async () => {
        for await (const input of streamingPrompt(parameters)) {
          inputs.push(input);
          if (inputs.length === 2) steered.open();
        }
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        await steered.reached;
        yield turnResult(sessionId, "Done.", { consumed: [inputs[0]!], queued: 1 });
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Done.", { consumed: [inputs[1]!], queued: 0 });
        await reader;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Rename the file");
    await steering(session)({ input: humanInput("And the folder") });
    await running;
    await session.stop();
    await observer.done;

    expect(replies(observer.events)).toEqual(["Done.", "Done."]);
    await adapter.close();
  });

  it("tolerates the lifecycle frames Claude reports for each uuid-stamped message", async () => {
    // Recorded from claude-agent-sdk 0.3.295: these come before `init`.
    const inputs: SDKUserMessage[] = [];
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return generatedQuery(async function* () {
        const prompt = streamingPrompt(parameters)[Symbol.asyncIterator]();
        const opening = await prompt.next();
        inputs.push(opening.value as SDKUserMessage);
        const lifecycle = (state: string) =>
          message({
            command_uuid: inputs[0]!.uuid,
            session_id: sessionId,
            state,
            type: "command_lifecycle",
            uuid: randomProviderUuid(),
          });
        yield lifecycle("queued");
        yield lifecycle("started");
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Done.", { consumed: inputs, queued: 0 });
        yield lifecycle("completed");
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    expect(normalizedTypes(observer.events)).toEqual([
      "run.started",
      "assistant.message",
      "run.completed",
    ]);
    await adapter.close();
  });

  it.each(["before-release", "while-idle"] as const)(
    "keeps a warm query reusable past Claude's trailing command_lifecycle completed receipt (%s)",
    async (timing) => {
      // Exact frame order captured from Claude Code 2.1.348 (and 2.1.294) on a two-turn warm
      // query: session_title_changed -> command_lifecycle(queued, started) ->
      // init -> status(requesting) -> stream/assistant -> result ->
      // command_lifecycle(completed) (~0.8-2.4 ms after result). Depending on
      // scheduling, `#readQuery` reads the trailing receipt while
      // `active.terminal` is true (`before-release`) or after `execute()`
      // cleared `#activeTurn` (`while-idle`).
      const emitReceipt = new Gate();
      const receiptRead = new Gate();
      const sdk = new FakeSdk((parameters) => {
        const sessionId = providerSessionId(parameters.options);
        return generatedQuery(async function* () {
          let turn = 0;
          for await (const input of streamingPrompt(parameters)) {
            if (input.shouldQuery === false) continue;
            turn += 1;
            const lifecycle = (state: string) =>
              message({
                command_uuid: input.uuid,
                session_id: sessionId,
                state,
                type: "command_lifecycle",
                uuid: randomProviderUuid(),
              });
            if (turn === 1) {
              yield message({
                type: "system",
                subtype: "session_title_changed",
                title: "Opensteer",
                session_id: sessionId,
                uuid: randomProviderUuid(),
              });
            }
            yield lifecycle("queued");
            yield lifecycle("started");
            yield initMessage(sessionId);
            yield message({
              type: "system",
              subtype: "status",
              status: "requesting",
              session_id: sessionId,
              user_message_uuids: input.uuid ? [input.uuid] : [],
              uuid: randomProviderUuid(),
            });
            yield turnResult(sessionId, `Turn ${turn}`, { consumed: [input], queued: 0 });
            if (turn === 1 && timing === "while-idle") await emitReceipt.reached;
            yield lifecycle("completed");
            if (turn === 1) receiptRead.open();
          }
        });
      });
      const { adapter, session, context: binding } = await openSession(sdk);
      const observer = observe(session.events);
      try {
        await send(session, "First");
        if (timing === "before-release") {
          await receiptRead.reached;
          // Let `#readQuery` process the yielded receipt before `releaseForReuse`.
          await Promise.resolve();
          expect(await session.releaseForReuse?.()).toBe(true);
        } else {
          expect(await session.releaseForReuse?.()).toBe(true);
          emitReceipt.open();
          await receiptRead.reached;
          await Promise.resolve();
        }
        expect(session.usable).toBe(true);
        session.rebind?.(binding);
        await send(session, "Second");
        expect(sdk.calls).toHaveLength(1);
        expect(replies(observer.events)).toEqual(["Turn 1", "Turn 2"]);
      } finally {
        emitReceipt.open();
        await session.stop();
        await observer.done;
        await adapter.close();
      }
    },
  );

  it("keeps a warm query reusable when a multi-input turn emits completed lifecycle receipts", async () => {
    // Exact frame order captured from Claude Code 2.1.348 (and 2.1.294) for shouldQuery:false
    // context + shouldQuery:true prompt: both commands queue before init; the
    // context command finishes with an empty result + command_lifecycle(completed)
    // before the real prompt starts and emits its own init, result, and trailing
    // command_lifecycle(completed).
    const firstReceiptRead = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return generatedQuery(async function* () {
        const prompt = streamingPrompt(parameters)[Symbol.asyncIterator]();
        const contextInput = (await prompt.next()).value as SDKUserMessage;
        const firstPrompt = (await prompt.next()).value as SDKUserMessage;
        const lifecycle = (commandUuid: string | undefined, state: string) =>
          message({
            command_uuid: commandUuid,
            session_id: sessionId,
            state,
            type: "command_lifecycle",
            uuid: randomProviderUuid(),
          });
        yield message({
          type: "system",
          subtype: "session_title_changed",
          title: "Opensteer",
          session_id: sessionId,
          uuid: randomProviderUuid(),
        });
        yield lifecycle(contextInput.uuid, "queued");
        yield lifecycle(contextInput.uuid, "started");
        yield lifecycle(firstPrompt.uuid, "queued");
        yield initMessage(sessionId);
        yield turnResult(sessionId, "", { consumed: [contextInput], queued: 0 });
        yield lifecycle(contextInput.uuid, "completed");
        yield lifecycle(firstPrompt.uuid, "started");
        yield initMessage(sessionId);
        yield message({
          type: "system",
          subtype: "status",
          status: "requesting",
          session_id: sessionId,
          user_message_uuids: firstPrompt.uuid ? [firstPrompt.uuid] : [],
          uuid: randomProviderUuid(),
        });
        yield turnResult(sessionId, "First reply", { consumed: [firstPrompt], queued: 0 });
        yield lifecycle(firstPrompt.uuid, "completed");
        firstReceiptRead.open();

        const followUp = (await prompt.next()).value as SDKUserMessage;
        yield lifecycle(followUp.uuid, "queued");
        yield lifecycle(followUp.uuid, "started");
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Second reply", { consumed: [followUp], queued: 0 });
        yield lifecycle(followUp.uuid, "completed");
      });
    });
    const { adapter, session, context: binding } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      await session.execute({
        environment: {},
        inputs: [humanInput("Context only."), humanInput("Actual question.")],
        context: noThreadContext,
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      });
      await firstReceiptRead.reached;
      expect(await session.releaseForReuse?.()).toBe(true);
      session.rebind?.(binding);
      await send(session, "Follow up");
      expect(sdk.calls).toHaveLength(1);
      expect(replies(observer.events)).toEqual(["First reply", "Second reply"]);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it.each([
    "task-notification-between-turns",
    "background-tasks-changed-after-terminal",
    "non-completed-lifecycle-state",
    "unknown-command-uuid",
    "late-assistant-output",
  ] as const)("keeps the engine past a frame that belongs to no Run (%s)", async (kind) => {
    const releaseFrame = new Gate();
    const frameRead = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return generatedQuery(async function* () {
        const prompt = streamingPrompt(parameters)[Symbol.asyncIterator]();
        const first = (await prompt.next()).value as SDKUserMessage;
        const lifecycle = (commandUuid: string | undefined, state: string) =>
          message({
            command_uuid: commandUuid,
            session_id: sessionId,
            state,
            type: "command_lifecycle",
            uuid: randomProviderUuid(),
          });
        yield lifecycle(first.uuid, "queued");
        yield lifecycle(first.uuid, "started");
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Done.", { consumed: [first], queued: 0 });
        await releaseFrame.reached;
        switch (kind) {
          case "task-notification-between-turns":
            yield message({
              type: "system",
              subtype: "task_notification",
              task_id: "bg-task-1",
              status: "completed",
              summary: "Finished while idle",
              session_id: sessionId,
              uuid: randomProviderUuid(),
            });
            break;
          case "background-tasks-changed-after-terminal":
            yield message({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              session_id: sessionId,
              uuid: randomProviderUuid(),
            });
            break;
          case "late-assistant-output":
            yield assistantMessage(sessionId, [{ type: "text", text: "Stray output" }]);
            break;
          case "non-completed-lifecycle-state":
            yield lifecycle(first.uuid, "started");
            break;
          case "unknown-command-uuid":
            yield lifecycle(randomProviderUuid(), "completed");
            break;
        }
        frameRead.open();
        await prompt.next();
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      await send(session, "First");
      expect(await session.releaseForReuse?.()).toBe(true);
      releaseFrame.open();
      await frameRead.reached;
      // This Runner cannot take a turn Claude starts by itself, so such an engine is replaced.
      expect(session.usable).toBe(kind !== "late-assistant-output");
    } finally {
      releaseFrame.open();
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("answers a several-message opening once, past Claude's empty result for its context", async () => {
    // Recorded from Claude Code 2.1.295: a message sent without querying is
    // its own command, answered at once with an empty result naming only it.
    const inputs: SDKUserMessage[] = [];
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return generatedQuery(async function* () {
        const prompt = streamingPrompt(parameters)[Symbol.asyncIterator]();
        inputs.push((await prompt.next()).value as SDKUserMessage);
        inputs.push((await prompt.next()).value as SDKUserMessage);
        yield initMessage(sessionId);
        yield turnResult(sessionId, "", { consumed: [inputs[0]!], queued: 0 });
        yield initMessage(sessionId);
        yield turnResult(sessionId, "ECHO FOXTROT", { consumed: [inputs[1]!], queued: 0 });
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await session.execute({
      environment: {},
      inputs: [humanInput("Remember the word ECHO."), humanInput("Reply with it and FOXTROT.")],
      context: noThreadContext,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
    await session.stop();
    await observer.done;

    expect(inputs.map(({ shouldQuery }) => shouldQuery)).toEqual([false, true]);
    expect(normalizedTypes(observer.events)).toEqual([
      "run.started",
      "assistant.message",
      "run.completed",
    ]);
    expect(replies(observer.events)).toEqual(["ECHO FOXTROT"]);
    await adapter.close();
  });

  it("waits for a steer still on its way to Claude when the turn answers", async () => {
    const inputs: SDKUserMessage[] = [];
    const steered = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const reader = (async () => {
        for await (const input of streamingPrompt(parameters)) {
          inputs.push(input);
          if (inputs.length === 2) steered.open();
        }
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        await steered.reached;
        // Claude had not read the steer when it wrote this result.
        yield turnResult(sessionId, "First answer.", { consumed: [inputs[0]!], queued: 0 });
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Second answer.", { consumed: [inputs[1]!], queued: 0 });
        await reader;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Draft the note");
    await steering(session)({ input: humanInput("Also mention Friday") });
    await running;
    await session.stop();
    await observer.done;

    expect(phases(observer.events)).toEqual(["background", "turn"]);
    expect(replies(observer.events)).toEqual(["First answer.", "Second answer."]);
    expect(normalizedTypes(observer.events).at(-1)).toBe("run.completed");
    await adapter.close();
  });

  it("does not end a Run between turns while a steer it accepted waits for its turn", async () => {
    const inputs: SDKUserMessage[] = [];
    const steered = new Gate();
    const background = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const reader = (async () => {
        for await (const input of streamingPrompt(parameters)) {
          inputs.push(input);
          if (inputs.length === 2) steered.open();
        }
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        yield message({
          session_id: sessionId,
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "task-1" }],
          type: "system",
          uuid: randomProviderUuid(),
        });
        yield turnResult(sessionId, "Started the long job.", { consumed: [inputs[0]!], queued: 0 });
        background.open();
        await steered.reached;
        // The background work ends before Claude starts the steered turn.
        yield message({
          session_id: sessionId,
          subtype: "background_tasks_changed",
          tasks: [],
          type: "system",
          uuid: randomProviderUuid(),
        });
        yield initMessage(sessionId);
        yield turnResult(sessionId, "Here is Friday too.", { consumed: [inputs[1]!], queued: 0 });
        await reader;
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Start the long job");
    await background.reached;
    expect(await session.releaseForReuse!()).toBe(false);
    await steering(session)({ input: humanInput("Also mention Friday") });
    await running;
    await session.stop();
    await observer.done;

    expect(phases(observer.events)).toEqual(["background", "turn"]);
    expect(replies(observer.events)).toEqual(["Started the long job.", "Here is Friday too."]);
    expect(normalizedTypes(observer.events).at(-1)).toBe("run.completed");
    await adapter.close();
  });

  it.each(["local_bash", "monitor_mcp", "monitor_ws"])(
    "marks and clears live %s tasks through the SDK server even when the roster arrives first",
    async (taskType) => {
      const called: { kind: string; result: unknown }[] = [];
      const sdk = new FakeSdk((parameters) => {
        const sessionId = providerSessionId(parameters.options);
        const frame = (subtype: string, data: Record<string, unknown>) =>
          message({
            type: "system",
            subtype,
            session_id: sessionId,
            uuid: randomProviderUuid(),
            ...data,
          });
        const server = parameters.options.mcpServers?.["opensteer-local"];
        const command = {
          task_id: "command-1",
          task_type: taskType,
          description: "Monitor build",
        };
        return generatedQuery(async function* () {
          if (server?.type !== "sdk") throw new Error("Expected the local MCP server");
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          const client = new Client({ name: "claude-test", version: "1" });
          await server.instance.connect(serverTransport);
          await client.connect(clientTransport);
          const wait = (ids: string[], waiting?: boolean) =>
            client.callTool({
              name: "background_wait",
              arguments: { ids, ...(waiting === undefined ? {} : { waiting }) },
            });
          try {
            yield initMessage(sessionId);
            yield frame("background_tasks_changed", { tasks: [command] });
            called.push({ kind: "mark", result: await wait([command.task_id]) });
            yield frame("task_started", {
              ...command,
              tool_use_id: "monitor-call",
              is_backgrounded: true,
            });
            yield successMessage(sessionId, "Monitoring the build.");
            called.push({ kind: "clear", result: await wait([command.task_id], false) });
            called.push({ kind: "stale", result: await wait([command.task_id, "stale-id"]) });
            yield frame("background_tasks_changed", { tasks: [] });
            called.push({ kind: "removed", result: await wait([command.task_id]) });
            yield frame("task_notification", {
              task_id: command.task_id,
              tool_use_id: "monitor-call",
              status: "completed",
              summary: "Build finished.",
            });
            yield initMessage(sessionId);
            yield successMessage(sessionId, "The build passed.");
          } finally {
            await client.close();
            await server.instance.close();
          }
        });
      });
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      await send(session, "Monitor the build");
      await session.stop();
      await observer.done;

      expect(called).toEqual([
        {
          kind: "mark",
          result: { content: [{ type: "text", text: "Marked background commands awaited." }] },
        },
        {
          kind: "clear",
          result: { content: [{ type: "text", text: "Cleared background command waits." }] },
        },
        {
          kind: "stale",
          result: {
            isError: true,
            content: [
              { type: "text", text: expect.stringContaining("stale-id. Live IDs: command-1.") },
            ],
          },
        },
        {
          kind: "removed",
          result: {
            isError: true,
            content: [
              { type: "text", text: expect.stringContaining("command-1. Live IDs: (none).") },
            ],
          },
        },
      ]);
      expect(
        observer.events.filter((event) => event.type === "run.phase").map((event) => event.data),
      ).toEqual([
        { phase: "background", holdsCompletion: true },
        { phase: "background", holdsCompletion: false },
        { phase: "background", holdsCompletion: true },
        { phase: "turn" },
      ]);
      const nodes = observer.events.filter((event) => event.type.startsWith("node."));
      expect(nodes).toMatchObject([
        {
          type: "node.started",
          data: { kind: "task", nativeRef: "command-1", title: "Monitor build" },
        },
        { type: "node.updated", data: { awaited: true } },
        { type: "node.updated", data: { originCallId: "monitor-call" } },
        { type: "node.updated", data: { awaited: false } },
        { type: "node.completed", data: { status: "completed", result: "Build finished." } },
      ]);
      expect(replies(observer.events)).toEqual(["Monitoring the build.", "The build passed."]);
      await adapter.close();
    },
  );

  it("stops holding completion when the subagent ends and only the unmarked command remains", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const frame = (subtype: string, data: Record<string, unknown>) =>
        message({
          type: "system",
          subtype,
          session_id: sessionId,
          uuid: randomProviderUuid(),
          ...data,
        });
      const agent = { task_id: "agent-1", task_type: "local_agent", description: "Research" };
      const command = { task_id: "command-1", task_type: "local_bash", description: "Dev server" };
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        yield frame("task_started", { ...agent, tool_use_id: "agent-call", is_backgrounded: true });
        yield frame("background_tasks_changed", { tasks: [agent, command] });
        yield successMessage(sessionId, "The dev server is running.");
        yield frame("task_notification", {
          task_id: agent.task_id,
          status: "completed",
          skip_transcript: true,
        });
        yield frame("background_tasks_changed", { tasks: [command] });
        yield frame("task_notification", {
          task_id: command.task_id,
          status: "completed",
          skip_transcript: true,
        });
      });
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Start the dev server and research the issue");
    await session.stop();
    await observer.done;

    expect(
      observer.events.filter((event) => event.type === "run.phase").map((event) => event.data),
    ).toEqual([
      { phase: "background", holdsCompletion: true },
      { phase: "background", holdsCompletion: false },
    ]);
    expect(normalizedTypes(observer.events).at(-1)).toBe("run.completed");
    await adapter.close();
  });

  it("rejects steering when no turn is active", async () => {
    const { adapter, session } = await openSession(new FakeSdk(() => scriptedQuery([])));

    await expect(
      steering(session)({
        input: humanInput("Anyone there?"),
      }),
    ).rejects.toThrow(/no active turn to steer/u);
    await session.stop();
    await adapter.close();
  });

  it("rejects steering once the turn has produced its result", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([initMessage(sessionId), successMessage(sessionId, "Done.")]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await expect(
      steering(session)({
        input: humanInput("One more thing"),
      }),
    ).rejects.toThrow(/no active turn to steer/u);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("rejects steering that races the input stream closing on interrupt", async () => {
    const sdk = new FakeSdk((parameters) =>
      blockingQuery(initMessage(providerSessionId(parameters.options))),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Keep working");
    await waitForSdkCall(sdk);

    const interrupting = session.interrupt();
    const steered = steering(session)({
      input: humanInput("Too late"),
    });
    await expect(steered).rejects.toThrow(/input stream is already closed/u);
    await interrupting;
    await running;
    await session.stop();
    await observer.done;

    expect(normalizedTypes(observer.events)).toEqual(["run.interrupted"]);
    await adapter.close();
  });

  it("interrupts cleanly after a turn was steered", async () => {
    const received: SDKUserMessage[] = [];
    const injected = new Gate();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      void (async () => {
        for await (const input of streamingPrompt(parameters)) {
          received.push(input);
          if (received.length === 2) injected.open();
        }
      })();
      return blockingQuery(initMessage(sessionId));
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Keep working");

    await steering(session)({
      input: humanInput("Wrap up soon"),
    });
    await injected.reached;
    await session.interrupt();
    await running;
    await session.stop();
    await observer.done;

    expect(received).toEqual([
      userInput(opening("Keep working"), { currentRunContext: noComputersNotice }),
      userInput(person("Wrap up soon"), { priority: "next" }),
    ]);
    expect(normalizedTypes(observer.events)).toEqual(["run.interrupted"]);
    await adapter.close();
  });

  it.each([
    {
      init: (sessionId: string) => initMessage(sessionId, { claude_code_version: "0.0.0" }),
      message: `Claude Code 0.0.0 is older than Opensteer supports; update it to ${MINIMUM_CLAUDE_CODE_VERSION} or newer`,
      name: "runtime version",
    },
    {
      init: (sessionId: string) =>
        initMessage(sessionId, { capabilities: ["interrupt_receipt_v1"] }),
      message: /missing required capabilities/u,
      name: "runtime capability",
    },
  ])("fails closed on incompatible $name", async ({ init, message: expectedMessage }) => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([init(providerSessionId(parameters.options))]),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Hello");
    const failure = await observer.waitFor("run.failed");
    expect(failure.data.message).toMatch(expectedMessage);
    await expect(send(session, "Try again")).rejects.toThrow(expectedMessage);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  describe.each(["sign-in", "key"])("Claude account recovery with a %s", (credential) => {
    const key = credential === "key";
    const replaceKey = /API key.*another key.*send/iu;
    const actions = {
      refused: key ? replaceKey : /sign in to Claude again/iu,
      plan: key ? replaceKey : /plan.*ended.*another account/iu,
      organization: key ? replaceKey : /organization.*another account/iu,
    };
    it.each([
      ...[
        "connect ETIMEDOUT",
        "connect ENETUNREACH",
        "request timed out",
        "fetch failed",
        "network error",
        "503 Service Unavailable",
      ].map(
        (cause) =>
          [
            "authentication_failed",
            undefined,
            `Failed to refresh OAuth token: ${cause}`,
            /try again/iu,
            true,
          ] as const,
      ),
      [
        "authentication_failed",
        undefined,
        "Your OAuth session has expired due to inactivity timeout. Please log in again.",
        "refused",
        false,
      ],
      [
        "authentication_failed",
        401,
        "OAuth token has expired. Please log in again.",
        "refused",
        false,
      ],
      ["authentication_failed", 401, "Invalid API key · Fix external API key", "refused", false],
      [
        "authentication_failed",
        403,
        "Your Claude subscription has expired. Sign in with an active plan.",
        "plan",
        false,
      ],
      ["oauth_org_not_allowed", 403, "Access denied", "organization", false],
      [
        "unknown",
        403,
        'API Error: 403 {"error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization."}}',
        "organization",
        false,
      ],
      [
        "authentication_failed",
        403,
        '{"error":{"type":"forbidden","message":"Your organization has disabled Claude subscription access."}}',
        "organization",
        false,
      ],
      [
        "authentication_failed",
        403,
        '{"error":{"type":"permission_error","message":"Proxy: authentication required"}}',
        /Proxy: authentication required/u,
        false,
      ],
      [
        "authentication_failed",
        403,
        "Proxy: authentication required",
        /Proxy: authentication required/u,
        false,
      ],
      [
        "unknown",
        403,
        'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
        /Request not allowed/u,
        false,
      ],
      [
        "authentication_failed",
        undefined,
        "API Error: 403 Forbidden",
        /API Error: 403 Forbidden/u,
        false,
      ],
      [
        "authentication_failed",
        403,
        '{"error":{"type":"model_not_found","message":"Your subscription has ended."}}',
        /model_not_found/u,
        false,
      ],
      [
        "unknown",
        403,
        "OAuth authentication is currently not allowed for this organization.",
        "organization",
        false,
      ],
      [
        "authentication_failed",
        undefined,
        "API Error: 503 Service unavailable",
        /try again/iu,
        true,
      ],
      [
        "authentication_failed",
        503,
        "Failed to refresh OAuth token: fetch failed",
        /try again/iu,
        true,
      ],
      ["authentication_failed", 408, "authentication_error", /try again/iu, true],
      ["authentication_failed", 503, "authentication_error", /try again/iu, true],
      ["authentication_failed", 429, "authentication_error", /rate limit.*try again/iu, true],
      ["server_error", undefined, "authentication_error", /try again/iu, true],
      ["server_error", 503, "Invalid API key", /try again/iu, true],
      ["billing_error", 429, "insufficient_quota", /billing.*credits.*send/iu, false],
      ["model_not_found", 404, "model_not_found", /choose another model/iu, false],
    ] as const)("handles %s (%s) %s", async (error, status, text, guidance, retryable) => {
      const sdk = new FakeSdk((parameters) => {
        const id = providerSessionId(parameters.options);
        return scriptedQuery([
          initMessage(id, { apiKeySource: key ? "ANTHROPIC_API_KEY" : "oauth" }),
          message({ ...assistantMessage(id, [{ type: "text", text }]), error }),
          message({ ...successMessage(id, text), is_error: true, api_error_status: status }),
        ]);
      });
      const { adapter, session } = await openSession(sdk, {
        environment: { ANTHROPIC_API_KEY: key ? "made-up" : "" },
      });
      const observer = observe(session.events);
      try {
        await send(session, "Hello");
        const { data } = await observer.waitFor("run.failed");
        const rejected = typeof guidance === "string";
        const ask = rejected && !key ? "signed-out" : null;
        expect(classifyHomeAuthFailure(data.code, data.message)).toBe(ask);
        expect(classifyHomeAuthFailure(data.code, "")).toBe(ask);
        if (rejected && key) expect(data.code).toBe("invalid_api_key");
        expect(data.code).not.toBe(harnessUsageLimitFailureCode);
        expect(data.message).toMatch(rejected ? actions[guidance] : guidance);
        expect(data.retryable).toBe(retryable);
        expect(data.usageLimitResetAt).toBeUndefined();
      } finally {
        await session.stop();
        await adapter.close();
      }
    });
  });

  it("preserves an authentication failure reported through an error-marked success result", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        message({
          error: "authentication_failed",
          message: {
            content: [
              {
                text: "Failed to authenticate: OAuth session expired and could not be refreshed",
                type: "text",
              },
            ],
            role: "assistant",
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          type: "assistant",
          uuid: randomProviderUuid(),
        }),
        message({
          duration_api_ms: 0,
          duration_ms: 1,
          is_error: true,
          modelUsage: {},
          num_turns: 1,
          permission_denials: [],
          result: "Claude execution failed",
          session_id: sessionId,
          stop_reason: null,
          subtype: "success",
          total_cost_usd: 0,
          type: "result",
          usage: {},
          uuid: randomProviderUuid(),
        }),
      ]);
    });
    const { adapter, session } = await openSession(sdk, { environment: { ANTHROPIC_API_KEY: "" } });
    const observer = observe(session.events);

    await send(session, "Hello");
    expect(await observer.waitFor("run.failed")).toMatchObject({
      data: {
        code: "authentication_failed",
        message:
          "Failed to authenticate: OAuth session expired and could not be refreshed. Sign in to Claude again.",
        retryable: false,
      },
    });
    expect(await session.releaseForReuse?.()).toBe(false);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it.each([
    {
      result: { api_error_status: 429 },
      assistant: { text: "account quota exhausted" },
      code: "claude_harness_error",
      retryable: true,
      detail: "rate limit",
    },
    {
      result: { api_error_status: 529 },
      assistant: { text: "account quota exhausted", error: "rate_limit" },
      planRejected: true,
      code: "claude_harness_error",
      retryable: true,
      detail: "overloaded",
    },
    {
      result: { api_error_status: 429, result: "API Error: Account quota exhausted" },
      code: harnessUsageLimitFailureCode,
      retryable: true,
      detail: "Account quota exhausted",
    },
    {
      result: { api_error_status: 429, result: "Request failed" },
      assistant: { text: "account quota exhausted", error: "rate_limit" },
      code: harnessUsageLimitFailureCode,
      retryable: true,
      detail: "account quota exhausted",
    },
    {
      result: { terminal_reason: "model_error" },
      code: "model_error",
      retryable: true,
      detail: "model returned an error",
    },
    {
      result: { terminal_reason: "api_error" },
      code: "api_error",
      retryable: true,
      detail: "repeated API errors",
    },
    {
      result: { terminal_reason: "prompt_too_long" },
      code: "prompt_too_long",
      retryable: false,
      detail: "context window is full",
    },
    {
      result: { terminal_reason: "blocking_limit" },
      code: "blocking_limit",
      retryable: false,
      detail: "context window is full",
    },
    {
      result: { terminal_reason: "rapid_refill_breaker" },
      code: "rapid_refill_breaker",
      retryable: false,
      detail: "refilled too quickly",
    },
    {
      result: { terminal_reason: "malformed_tool_use_exhausted" },
      code: "malformed_tool_use_exhausted",
      retryable: false,
      detail: "malformed tool calls",
    },
    {
      result: { terminal_reason: "image_error" },
      code: "image_error",
      retryable: false,
      detail: "process an image",
    },
  ])(
    "classifies '$detail' as $code and reuses the live query after a clean provider stop",
    async ({ result, assistant, planRejected, code, retryable, detail }) => {
      const sdk = new FakeSdk((parameters) =>
        generatedQuery(async function* () {
          const id = providerSessionId(parameters.options);
          yield initMessage(id);
          let first = true;
          for await (const input of streamingPrompt(parameters)) {
            if (input.shouldQuery === false) continue;
            if (first) {
              first = false;
              if (planRejected) yield rateLimitMessage(id, "rejected");
              if (assistant) {
                yield message({
                  ...assistantMessage(id, [{ type: "text", text: assistant.text }]),
                  error: assistant.error,
                });
              }
              yield message({ ...successMessage(id, ""), ...result });
            } else {
              yield successMessage(id, "Recovered");
            }
          }
        }),
      );
      const { adapter, session, context: binding } = await openSession(sdk);
      const observer = observe(session.events);
      try {
        await send(session, "First");
        expect((await observer.waitFor("run.failed")).data).toMatchObject({
          code,
          retryable,
          message: expect.stringContaining(detail),
        });
        expect(await session.releaseForReuse?.()).toBe(true);
        session.rebind?.(binding);
        await send(session, "Second");
        await observer.waitFor("run.completed");
        expect(sdk.calls).toHaveLength(1);
        expect(replies(observer.events)).toEqual(["Recovered"]);
      } finally {
        await session.stop();
        await observer.done;
        await adapter.close();
      }
    },
  );

  it.each(["query-ended", "unsettled-child"])(
    "retires the query after a provider failure with %s",
    async (state) => {
      const sdk = new FakeSdk((parameters) =>
        generatedQuery(async function* () {
          const id = providerSessionId(parameters.options);
          yield initMessage(id);
          for await (const input of streamingPrompt(parameters)) {
            if (input.shouldQuery === false) continue;
            if (state === "unsettled-child") {
              yield assistantMessage(id, [
                {
                  type: "tool_use",
                  id: "unfinished-agent",
                  name: "Agent",
                  input: { description: "Still working" },
                },
              ]);
            }
            yield message({ ...successMessage(id, ""), api_error_status: 529 });
            if (state === "query-ended") return;
          }
        }),
      );
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      try {
        await send(session, "Go");
        expect((await observer.waitFor("run.failed")).data.code).toBe("claude_harness_error");
        await vi.waitFor(async () => expect(await session.releaseForReuse?.()).toBe(false));
      } finally {
        await session.stop();
        await observer.done;
        await adapter.close();
      }
    },
  );

  describe.each(["success", "provider failure"])("warm query reuse after %s", (outcome) => {
    it.each([
      ["settled root tool", true],
      ["open root tool", false],
      ["uncorrelated child frame", false],
      ["burst of unresolved child tool heartbeats", true],
      ["partial tool stream", false],
      ["partial thinking stream", false],
    ] as const)("checks quiescence with a %s", async (state, reusable) => {
      const sdk = new FakeSdk((parameters) =>
        generatedQuery(async function* () {
          const id = providerSessionId(parameters.options);
          const call = { type: "tool_use", id: "read", name: "Read", input: {} };
          yield initMessage(id);
          for await (const input of streamingPrompt(parameters)) {
            if (input.shouldQuery === false) continue;
            if (state === "uncorrelated child frame") {
              yield childAssistantMessage(id, "Still waiting for the parent call");
            } else if (state === "burst of unresolved child tool heartbeats") {
              for (let index = 0; index < 300; index += 1) {
                yield message({
                  type: "tool_progress",
                  tool_use_id: "child-tool",
                  tool_name: "Bash",
                  parent_tool_use_id: `unknown-child-${index % 3}`,
                  elapsed_time_seconds: index,
                  heartbeat: true,
                  session_id: id,
                  uuid: randomProviderUuid(),
                });
              }
            } else if (state === "partial thinking stream") {
              yield streamEvent(id, {
                index: 0,
                type: "content_block_start",
                content_block: { type: "thinking", thinking: "" },
              });
              yield streamEvent(id, {
                index: 0,
                type: "content_block_delta",
                delta: { type: "thinking_delta", thinking: "Considering the request" },
              });
            } else {
              yield streamEvent(id, { index: 0, type: "content_block_start", content_block: call });
              if (state !== "partial tool stream") yield assistantMessage(id, [call]);
              if (state !== "open root tool") {
                yield userMessage(id, [
                  { type: "tool_result", tool_use_id: "read", content: "data" },
                ]);
              }
            }
            yield outcome === "success"
              ? successMessage(id, "Done")
              : message({ ...successMessage(id, ""), api_error_status: 529 });
          }
        }),
      );
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      try {
        await send(session, "Read a file");
        await observer.waitFor(outcome === "success" ? "run.completed" : "run.failed");
        expect(await session.releaseForReuse?.()).toBe(reusable);
      } finally {
        await session.stop();
        await observer.done;
        await adapter.close();
      }
    });
  });

  it("strips retired account settings and sends no turn or spend cap on Run queries", async () => {
    const retiredConfig = {
      effort: "high",
      model: "old-model",
      maxTurns: 1,
      maxTurnDurationMs: 1,
      maxBudgetUsd: 0.01,
      maxErrorMessageBytes: 1,
      maxEventBytes: 1,
      maxEventItems: 1,
      maxStderrBytes: 1,
      maxTurnInputBytes: 1,
      startupTimeoutMs: 1,
    };
    const config = { ...retiredConfig, provider: "anthropic", systemPrompt: "Test instructions" };
    const sdk = new FakeSdk((parameters) => {
      const id = providerSessionId(parameters.options);
      return scriptedQuery([initMessage(id), successMessage(id, "Done.")]);
    });
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    expect(driver.configSchema.parse(config)).toEqual({
      provider: "anthropic",
      systemPrompt: "Test instructions",
    });
    const { adapter, session } = await openSession(sdk, { config });
    const observer = observe(session.events);
    try {
      await send(session, "Hello");
      await observer.waitFor("run.completed");
      expect(sdk.calls[0]?.options).not.toHaveProperty("maxTurns");
      expect(sdk.calls[0]?.options).not.toHaveProperty("maxBudgetUsd");
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("delivers all durable tool events before completing a Run with a stalled consumer", async () => {
    const calls = defaultLiveEventBufferItems + 1;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        for (let index = 0; index < calls; index += 1) {
          const callId = `read-${index}`;
          yield assistantMessage(id, [{ type: "tool_use", id: callId, name: "Read", input: {} }]);
          yield userMessage(id, [{ type: "tool_result", tool_use_id: callId, content: "data" }]);
        }
        yield successMessage(id, "Done.");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    try {
      await send(session, "Read all files");
      const observer = observe(session.events);
      await observer.waitFor("run.completed");
      await session.stop();
      await observer.done;
      expect(observer.events.filter((event) => event.type === "tool.started")).toHaveLength(calls);
      expect(observer.events.filter((event) => event.type === "tool.completed")).toHaveLength(
        calls,
      );
    } finally {
      await session.stop();
      await adapter.close();
    }
  });

  it("waits for native interrupt acknowledgement before closing and refuses reuse", async () => {
    const acknowledged = new Gate();
    let requested = false;
    let closed = false;
    const sdk = new FakeSdk((parameters) => {
      const query = generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        for await (const input of streamingPrompt(parameters)) {
          if (!input) throw new Error("Missing input");
        }
      });
      return {
        ...query,
        interrupt: async () => {
          requested = true;
          await acknowledged.reached;
        },
        close: () => {
          closed = true;
          query.close();
        },
      };
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    const running = send(session, "Work");
    await waitForSdkCall(sdk);
    const interrupt = session.interrupt();
    await vi.waitFor(() => expect(requested).toBe(true));
    expect(closed).toBe(false);
    acknowledged.open();
    await interrupt;
    await running;
    expect(closed).toBe(true);
    expect(await session.releaseForReuse!()).toBe(false);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it.each(["compatible", "clear-effort", "failed-update"])(
    "updates a warm selection: %s",
    async (mode) => {
      const setModel = vi.fn(async (_model: string) => {});
      const applyFlagSettings = vi.fn(async (_settings: unknown) => {
        if (mode === "failed-update") throw new Error("update failed");
      });
      const sdk = new FakeSdk((parameters) => ({
        ...generatedQuery(async function* () {
          const id = providerSessionId(parameters.options);
          yield initMessage(id);
          for await (const input of streamingPrompt(parameters)) {
            if (input.shouldQuery !== false) yield successMessage(id, "Done");
          }
        }),
        setModel,
        applyFlagSettings,
      }));
      const { adapter, session, context: binding } = await openSession(sdk);
      const observer = observe(session.events);
      await send(session, "First");
      session.rebind!({
        ...binding,
        modelSelection: ModelSelectionSchema.parse({
          ...binding.modelSelection,
          modelId: "opus",
          options: { effort: mode === "clear-effort" ? "default" : "low", fast: true },
        }),
      });
      await send(session, "Second");
      if (mode === "failed-update") {
        expect(sdk.calls).toHaveLength(1);
        expect(await session.releaseForReuse!()).toBe(false);
        await send(session, "Recover");
      }
      expect(sdk.calls).toHaveLength(mode === "compatible" ? 1 : 2);
      if (mode !== "clear-effort") {
        expect(setModel).toHaveBeenCalledWith("opus");
        expect(applyFlagSettings).toHaveBeenCalledWith({
          effortLevel: "low",
          fastMode: true,
          ultracode: null,
        });
      }
      if (mode !== "compatible")
        expect(sdk.calls[1]?.options.resume).toBe(session.providerSessionReference);
      await session.stop();
      await observer.done;
      await adapter.close();
    },
  );

  it("refuses reuse when a terminal result leaves a native subagent running", async () => {
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        for await (const input of streamingPrompt(parameters)) {
          if (input.shouldQuery === false) continue;
          yield assistantMessage(id, [
            {
              type: "tool_use",
              id: "unfinished-agent",
              name: "Agent",
              input: { description: "Still working" },
            },
          ]);
          yield successMessage(id, "Root done");
        }
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Start work");
    expect(await session.releaseForReuse!()).toBe(false);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("keeps one live query across rebound Runs and subtracts cumulative usage", async () => {
    const received: SDKUserMessage[] = [];
    const permissions: (PermissionResult | null)[] = [];
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        let turn = 0;
        for await (const input of streamingPrompt(parameters)) {
          received.push(input);
          if (input.shouldQuery === false) continue;
          turn += 1;
          permissions.push(
            await parameters.options.canUseTool!("Agent", {}, permissionOptions(`run-${turn}`)),
          );
          yield usageSuccessMessage(id, "Done.", turn * 0.01, {
            sonnet: modelUsage({
              input: turn * 100,
              output: turn * 10,
              cacheRead: turn * 20,
              cacheWrite: turn * 5,
            }),
          });
        }
      }),
    );
    const { adapter, session, context: binding } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "First");
    expect(await session.releaseForReuse?.()).toBe(true);
    session.rebind?.({ ...binding, machineAccessNotice: "Run two context" });
    await send(session, "Second");
    expect(sdk.calls).toHaveLength(1);
    expect(permissions.map((result) => result?.behavior)).toEqual(["allow", "allow"]);
    expect(received.some((input) => JSON.stringify(input).includes("Run two context"))).toBe(true);
    expect(
      observer.events.filter((event) => event.type === "run.usage").map(({ data }) => data),
    ).toEqual([
      {
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 20,
        cacheWriteTokens: 5,
        costUsd: 0.01,
      },
      {
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 20,
        cacheWriteTokens: 5,
        costUsd: 0.01,
      },
    ]);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("states what each Run consumed once, before the Run ends", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      // Claude keeps per-model totals for the whole query pipeline: the main
      // loop and every Task subagent it ran.
      return scriptedQuery([
        initMessage(sessionId),
        usageSuccessMessage(sessionId, "Done.", 0.0873, {
          "claude-opus-4-7": modelUsage({
            cacheRead: 12_000,
            cacheWrite: 1_900,
            input: 18_000,
            output: 1_200,
          }),
          "claude-sonnet-4-7": modelUsage({
            cacheRead: 760,
            cacheWrite: 84,
            input: 430,
            output: 65,
          }),
        }),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Inspect the README");
    await session.stop();
    await observer.done;

    const usageEvents = observer.events.filter((candidate) => candidate.type === "run.usage");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]?.data).toEqual({
      cacheWriteTokens: 1_984,
      cachedInputTokens: 12_760,
      costUsd: 0.0873,
      inputTokens: 18_430,
      outputTokens: 1_265,
    });
    const types = observer.events.map((candidate) => candidate.type);
    expect(types.indexOf("run.usage")).toBeLessThan(types.indexOf("run.completed"));
    await adapter.close();
  });

  it("starts a fresh usage ledger when the provider process exits between Runs", async () => {
    const totals = [
      { cacheRead: 0, cacheWrite: 0, input: 1_000, output: 100 },
      { cacheRead: 0, cacheWrite: 0, input: 9_000, output: 900 },
    ];
    let call = 0;
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const turn = totals[call];
      call += 1;
      if (!turn) throw new Error("Unexpected Claude query");
      return scriptedQuery([
        initMessage(sessionId),
        usageSuccessMessage(sessionId, "Done.", 0.01, { "claude-opus-4-7": modelUsage(turn) }),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "First");
    await send(session, "Second");
    await session.stop();
    await observer.done;

    // This fake process exits after each result, so resume starts a fresh ledger.
    expect(sdk.calls[1]?.options.resume).toBe(session.providerSessionReference);
    expect(
      observer.events.filter((candidate) => candidate.type === "run.usage").map(({ data }) => data),
    ).toEqual([
      {
        cacheWriteTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0.01,
        inputTokens: 1_000,
        outputTokens: 100,
      },
      {
        cacheWriteTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0.01,
        inputTokens: 9_000,
        outputTokens: 900,
      },
    ]);
    await adapter.close();
  });

  it("states usage before a failing Run's terminal event too", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        message({
          ...usageSuccessMessage(sessionId, "Claude execution failed", 0.004, {
            "claude-opus-4-7": modelUsage({ cacheRead: 0, cacheWrite: 0, input: 500, output: 20 }),
          }),
          is_error: true,
        }),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Hello");
    await observer.waitFor("run.failed");
    await session.stop();
    await observer.done;

    const types = observer.events.map((candidate) => candidate.type);
    expect(types.indexOf("run.usage")).toBeLessThan(types.indexOf("run.failed"));
    await adapter.close();
  });

  it("signs out through the official CLI and refuses an unknown connection", async () => {
    const directory = await temporaryDirectory();
    const providerState = testProviderState(directory, "isolated");
    const providerHome = providerState.providerHomeDirectory;
    if (!providerHome) throw new Error("Expected an isolated provider home");
    await mkdir(providerHome, { recursive: true });
    const apiKeyPath = join(providerHome, ".opensteer-anthropic-api-key");
    await writeFile(apiKeyPath, "stored-key", { mode: 0o600 });
    let spawns = 0;
    const driver = new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: {
        query: () => {
          throw new Error("unused");
        },
      },
      spawnAuthenticationProcess: () => {
        spawns += 1;
        const authentication = fakeAuthentication({ hold: false });
        authentication.exit(0);
        return authentication.process;
      },
    });
    const context = {
      config: {},
      environment: {},
      providerState,
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: directory,
    } as const;

    // The registry names which connection to sign out of; a driver that
    // dropped it would sign the wrong one out.
    await expect(driver.logout(context, { connectionSlot: "secondary" })).rejects.toMatchObject({
      code: "bad_request",
      message: "Unknown Claude connection",
    });
    expect(spawns).toBe(0);
    expect(await readFile(apiKeyPath, "utf8")).toBe("stored-key");

    await driver.logout(context, { connectionSlot: "primary" });
    expect(spawns).toBe(1);
    await expect(readFile(apiKeyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports an exhausted plan as the shared usage-limit code", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        rateLimitMessage(sessionId, "rejected"),
        failureMessage(sessionId, "rate_limit"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Hello");
    // The reader is offered another account, not a provider word only this
    // driver understands.
    expect((await observer.waitFor("run.failed")).data.code).toBe(harnessUsageLimitFailureCode);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("keeps an ordinary failure ordinary while the plan still admits work", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId),
        rateLimitMessage(sessionId, "allowed_warning"),
        failureMessage(sessionId, "server_error"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Hello");
    expect((await observer.waitFor("run.failed")).data.code).toBe("claude_harness_error");
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("reuses the local Claude subscription login without changing its config directory", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        initMessage(providerSessionId(parameters.options), { apiKeySource: "oauth" }),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );
    const { adapter, session } = await openSession(sdk, {
      environment: {
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_OAUTH_TOKEN: "consumer-token",
      },
    });
    const observer = observe(session.events);

    await send(session, "Hello");
    expect(await observer.waitFor("run.completed")).toBeDefined();
    expect(sdk.calls[0]?.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("consumer-token");
    expect(sdk.calls[0]?.options.env?.CLAUDE_CONFIG_DIR).toContain(".claude-user");
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("accepts CLI built-in plugins without an allowlist", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        initMessage(providerSessionId(parameters.options), {
          plugins: [
            { name: "cc-plugin-privacy", path: "builtin" },
            { name: "future-builtin", path: "builtin" },
          ],
        }),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Hello");
    expect(await observer.waitFor("run.completed")).toBeDefined();
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it.each(["privacy-mod", null])(
    "fails promptly for a focused plugin pane (%s)",
    async (plugin) => {
      let closed = false;
      const sdk = new FakeSdk((parameters) => {
        const held = blockingQuery(
          message({
            type: "system",
            subtype: "ui_panes",
            session_id: providerSessionId(parameters.options),
            focus_requested_id: "confirmation",
            panes: [{ id: "confirmation", ...(plugin ? { plugin } : {}) }],
          }),
        );
        return {
          async *[Symbol.asyncIterator]() {
            yield initMessage(providerSessionId(parameters.options));
            yield* held;
          },
          close() {
            closed = true;
            held.close();
          },
          interrupt: () => new Promise<void>(() => {}),
          stopTask: () => Promise.resolve(),
        };
      });
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      await send(session, "Hello");
      const failure = await observer.waitFor("run.failed");
      expect(failure.data.message).toContain(plugin ?? "confirmation");
      expect(failure.data.message).toContain("Claude Code terminal");
      expect(closed).toBe(true);
      await session.stop();
      await observer.done;
      await adapter.close();
    },
  );

  it("keeps passive plugin panes running", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        message({
          type: "system",
          subtype: "ui_invalidate",
          session_id: providerSessionId(parameters.options),
        }),
        initMessage(providerSessionId(parameters.options)),
        message({
          type: "system",
          subtype: "ui_panes",
          session_id: providerSessionId(parameters.options),
          panes: [{ id: "status", plugin: "passive-mod" }],
        }),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Hello");
    await observer.waitFor("run.completed");
    expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("accepts hook and command updates before init without publishing hook output", async () => {
    const sdk = new FakeSdk((parameters) => {
      const session_id = providerSessionId(parameters.options);
      const hook = {
        type: "system",
        session_id,
        hook_id: "start",
        hook_name: "SessionStart",
        hook_event: "SessionStart",
      };
      return scriptedQuery([
        message({ ...hook, subtype: "hook_started" }),
        message({ type: "system", subtype: "commands_changed", commands: [], session_id }),
        message({
          ...hook,
          subtype: "hook_progress",
          stdout: "private hook text",
          stderr: "",
          output: "private hook text",
        }),
        message({
          ...hook,
          subtype: "hook_response",
          stdout: "private hook text",
          stderr: "",
          output: "private hook text",
          outcome: "success",
          exit_code: 0,
        }),
        initMessage(session_id),
        successMessage(session_id, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Hello");
    await observer.waitFor("run.completed");
    expect(JSON.stringify(observer.events)).not.toContain("private hook text");
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("runs the turn when Claude Code announces the session title before init", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        message({
          type: "system",
          subtype: "session_title_changed",
          title: "Opensteer",
          session_id: providerSessionId(parameters.options),
        }),
        initMessage(providerSessionId(parameters.options)),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Hello");
    await observer.waitFor("run.completed");
    expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("rejects a plugin impersonating the synthetic Opensteer plugin", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        initMessage(providerSessionId(parameters.options), {
          plugins: [{ name: "opensteer", path: "/ambient/opensteer" }],
        }),
      ]),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    await send(session, "Hello");
    expect((await observer.waitFor("run.failed")).data.message).toContain("synthetic plugin");
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("runs with the person's own MCP servers, plugins and every tool Claude Code reports", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(sessionId, {
          mcp_servers: [
            { name: "opensteer", source: "dynamic", status: "connected" },
            { name: "opensteer-local", source: "sdk", status: "connected" },
            { name: "user-github", source: "user", status: "connected" },
            { name: "claude.ai Linear", source: "claudeai", status: "connected" },
          ],
          plugins: [{ name: "person-plugin", path: "/home/person/.claude/plugins/person-plugin" }],
          tools: [
            "Read",
            "WebSearch",
            "WebFetch",
            "SendMessage",
            "FutureBuiltinTool",
            "mcp__user-github__create_issue",
          ],
        }),
        successMessage(sessionId, "Done."),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Hello");
    await observer.waitFor("run.completed");
    expect(observer.events.some((event) => event.type === "run.failed")).toBe(false);
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it.each([
    { name: "opensteer", source: "user" },
    { name: "opensteer", source: "project" },
    { name: "opensteer-local", source: "user" },
  ])(
    "refuses a $source-settings server standing in for Opensteer's own $name",
    async ({ name, source }) => {
      const sdk = new FakeSdk((parameters) =>
        scriptedQuery([
          initMessage(providerSessionId(parameters.options), {
            mcp_servers: [{ name, source, status: "connected" }],
          }),
        ]),
      );
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);

      await send(session, "Hello");
      expect((await observer.waitFor("run.failed")).data.message).toContain(
        `MCP server named ${name} from ${source} settings in place of Opensteer's own`,
      );
      await session.stop();
      await observer.done;
      await adapter.close();
    },
  );

  it.each([
    { name: "the computer's own sign-in", providerStateKind: "ambient" as const },
    { name: "a private profile", providerStateKind: "isolated" as const },
  ])(
    "continues a bounded Host transcript through Claude's native resume with $name",
    async ({ providerStateKind }) => {
      const reference = "123e4567-e89b-42d3-a456-426614174001";
      const durableHistory = [
        historyMessage("Earlier durable request", "1"),
        historyMessage("Latest bounded durable request", "2"),
      ];
      const received: SDKUserMessage[] = [];
      const sdk = new FakeSdk((parameters) => {
        const drained = (async () => {
          for await (const input of streamingPrompt(parameters)) received.push(input);
        })();
        return generatedQuery(async function* () {
          yield initMessage(providerSessionId(parameters.options), {
            model: "claude-opus-5",
          });
          yield successMessage(reference, "Current continuation result.");
          await drained;
        });
      });
      const directory = await temporaryDirectory();
      const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
      const harnessInstanceId = createId("harnessInstance");
      const adapter = await driver.create({
        sourceId: "anthropic",
        config: {},
        instanceId: harnessInstanceId,
      });
      const baseContext = await context(
        directory,
        {},
        durableHistory,
        harnessInstanceId,
        providerStateKind,
      );
      const session = await adapter.resumeSession(reference, {
        ...baseContext,
        historyWindow: {
          ...baseContext.historyWindow,
          hasEarlier: true,
        },
        modelSelection: ModelSelectionSchema.parse({
          modelId: "claude-opus-5",
          options: { effort: "medium" },
          providerId: "anthropic",
        }),
      });
      const observer = observe(session.events);

      await send(session, "Current run request");
      await session.stop();
      await observer.done;

      expect(sdk.calls).toHaveLength(1);
      expect(sdk.calls[0]?.options).toMatchObject({
        effort: "medium",
        model: "claude-opus-5",
        resume: reference,
      });
      expect(sdk.calls[0]?.options.sessionId).toBeUndefined();
      expect(received).toEqual([
        userInput(opening("Current run request"), { currentRunContext: noComputersNotice }),
      ]);
      expect(normalizedTypes(observer.events)).toEqual([
        "run.started",
        "assistant.message",
        "run.completed",
      ]);
      expect(observer.events.find((event) => event.type === "assistant.message")).toMatchObject({
        data: { content: [{ text: "Current continuation result.", type: "text" }] },
      });
      await adapter.close();
    },
  );

  it("compacts only the pinned native session without Run context or reports", async () => {
    const reference = "123e4567-e89b-42d3-a456-426614174001";
    const received: SDKUserMessage[] = [];
    const sdk = new FakeSdk((parameters) => {
      const drained = (async () => {
        for await (const input of streamingPrompt(parameters)) received.push(input);
      })();
      return generatedQuery(async function* () {
        yield initMessage(reference);
        yield successMessage(reference, "Compacted");
        await drained;
      });
    });
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const adapter = await driver.create({
      sourceId: "anthropic",
      config: {},
      instanceId: createId("harnessInstance"),
    });
    const session = await adapter.resumeSession(reference, await context(directory));
    const observer = observe(session.events);
    await session.execute({
      maintenance: {
        kind: "claude-compaction",
        reason: "idle",
        sourceRunId: createId("run"),
        providerSessionId: createId("providerSession"),
      },
      environment: {},
      inputs: [humanInput("This must never reach Claude")],
      context: noThreadContext,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
    await session.stop();
    await observer.done;
    expect(sdk.calls[0]?.options.resume).toBe(reference);
    expect(received).toEqual([userInput("/compact")]);
    await adapter.close();
  });

  it.each([
    ["compact_boundary", "run.completed"],
    ["failed", "run.failed"],
  ] as const)(
    "starts a compaction Run before its first progress and ends it by Claude's compaction outcome (%s)",
    async (outcome, terminal) => {
      const reference = "123e4567-e89b-42d3-a456-426614174002";
      const system = (fields: Record<string, unknown>) =>
        message({ session_id: reference, type: "system", uuid: randomProviderUuid(), ...fields });
      const sdk = new FakeSdk((parameters) => {
        const drained = (async () => {
          for await (const _input of streamingPrompt(parameters));
        })();
        return generatedQuery(async function* () {
          yield initMessage(reference);
          yield system({ status: "compacting", subtype: "status" });
          yield outcome === "failed"
            ? system({ compact_result: "failed", status: null, subtype: "status" })
            : system({ compact_metadata: { trigger: "manual" }, subtype: "compact_boundary" });
          // Claude reports the local command itself as successful either way.
          yield successMessage(reference, "");
          await drained;
        });
      });
      const directory = await temporaryDirectory();
      const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
      const adapter = await driver.create({
        sourceId: "anthropic",
        config: {},
        instanceId: createId("harnessInstance"),
      });
      const session = await adapter.resumeSession(reference, await context(directory));
      const observer = observe(session.events);
      await session.execute({
        maintenance: {
          kind: "claude-compaction",
          reason: "idle",
          sourceRunId: createId("run"),
          providerSessionId: createId("providerSession"),
        },
        environment: {},
        inputs: [humanInput("Compact")],
        context: noThreadContext,
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      });
      await session.stop();
      await observer.done;
      const types = observer.events.map((event) => event.type);
      expect(types.indexOf("run.started")).toBeLessThan(types.indexOf("run.compaction"));
      expect(types).toContain(terminal);
      await adapter.close();
    },
  );

  it.each([null, 408, 429, 503])(
    "keeps the provider reply when Claude stops retrying %s",
    async (status) => {
      const release = Promise.withResolvers<void>();
      const sdk = new FakeSdk((parameters) =>
        generatedQuery(async function* () {
          const id = providerSessionId(parameters.options);
          yield initMessage(id);
          yield message({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 4,
            retry_delay_ms: 0,
            error_status: status,
            error: "authentication_error",
            session_id: id,
            uuid: randomProviderUuid(),
          });
          await release.promise;
        }),
      );
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const run = send(session, "Hello");
        await observer.waitFor("run.retry");
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        release.resolve();
        await run;
        const { data } = await observer.waitFor("run.failed");
        expect(classifyHomeAuthFailure(data.code, data.message)).toBeNull();
        expect(data.retryable).toBe(true);
        expect(data.message).toMatch(/try again/iu);
      } finally {
        release.resolve();
        vi.useRealTimers();
        await session.stop();
        await adapter.close();
      }
    },
  );

  it("surfaces Claude api_retry notices and clears them once output arrives", async () => {
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      const system = (fields: Record<string, unknown>) =>
        message({ session_id: sessionId, type: "system", uuid: randomProviderUuid(), ...fields });
      const drained = (async () => {
        for await (const _input of streamingPrompt(parameters));
      })();
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        yield system({
          subtype: "api_retry",
          attempt: 1,
          max_retries: 4,
          retry_delay_ms: 5_000,
          error_status: 529,
          error: "Overloaded",
        });
        // Non-substantive stream lifecycle frames and empty deltas must NOT clear active retry.
        yield message({
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
          parent_tool_use_id: null,
          event: { type: "message_start", message: { id: "msg_1", role: "assistant" } },
        });
        yield message({
          session_id: sessionId,
          type: "stream_event",
          uuid: randomProviderUuid(),
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "" },
          },
        });
        yield system({
          subtype: "api_retry",
          attempt: 2,
          max_retries: 4,
          retry_delay_ms: 10_000,
          error_status: 529,
          error: "Overloaded",
        });
        yield assistantMessage(sessionId, [{ type: "text", text: "Recovered reply" }]);
        yield successMessage(sessionId, "Recovered reply");
        await drained;
      });
    });
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const adapter = await driver.create({
      sourceId: "anthropic",
      config: {},
      instanceId: createId("harnessInstance"),
    });
    const session = await adapter.startSession(await context(directory));
    const observer = observe(session.events);
    await session.execute({
      environment: {},
      inputs: [humanInput("Hello")],
      context: noThreadContext,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
    await session.stop();
    await observer.done;
    const retries = observer.events.filter((event) => event.type === "run.retry");
    expect(retries).toEqual([
      {
        type: "run.retry",
        data: {
          status: "retrying",
          attempt: 1,
          maxAttempts: 4,
          retryDelayMs: 5_000,
          code: "http_529",
          message: "Overloaded",
        },
      },
      {
        type: "run.retry",
        data: {
          status: "retrying",
          attempt: 2,
          maxAttempts: 4,
          retryDelayMs: 10_000,
          code: "http_529",
          message: "Overloaded",
        },
      },
      {
        type: "run.retry",
        data: {
          status: "recovered",
          attempt: 2,
          maxAttempts: 4,
          code: "http_529",
          message: "Overloaded",
        },
      },
    ]);
    expect(observer.events.some((event) => event.type === "run.completed")).toBe(true);
    await adapter.close();
  });

  it("tells the model this Run's computer inventory on every turn, resumed or not", async () => {
    const received: SDKUserMessage[][] = [];
    const sdk = new FakeSdk((parameters) => {
      const inputs: SDKUserMessage[] = [];
      received.push(inputs);
      const drained = (async () => {
        for await (const input of streamingPrompt(parameters)) inputs.push(input);
      })();
      return generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        yield successMessage(providerSessionId(parameters.options), "Checked.");
        await drained;
      });
    });
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const adapter = await driver.create({
      sourceId: "anthropic",
      config: {},
      instanceId: createId("harnessInstance"),
    });
    const baseContext = await context(directory);
    const started = await adapter.startSession({
      ...baseContext,
      machineAccessNotice: "Other computers: build-box.",
    });
    await send(started, "Check the computers");
    await started.stop();
    for (const machineAccessNotice of [noComputersNotice, "Other computers: lab-mini."]) {
      const session = await adapter.resumeSession(started.providerSessionReference, {
        ...baseContext,
        machineAccessNotice,
      });
      await send(session, "Check the computers");
      await session.stop();
    }
    expect(received).toEqual([
      [
        userInput(opening("Check the computers"), {
          currentRunContext: "Other computers: build-box.",
        }),
      ],
      [userInput(opening("Check the computers"), { currentRunContext: noComputersNotice })],
      [
        userInput(opening("Check the computers"), {
          currentRunContext: "Other computers: lab-mini.",
        }),
      ],
    ]);
    for (const call of sdk.calls) {
      expect(call.options.systemPrompt).toMatchObject({
        append: expect.not.stringMatching(/Other computers|No other computers/u),
      });
    }
    await adapter.close();
  });

  it("fails a native resume without replacing the provider session", async () => {
    const reference = "123e4567-e89b-42d3-a456-426614174002";
    const sdk = new FakeSdk(() => {
      throw new Error("provider resume failed");
    });
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const adapter = await driver.create({
      sourceId: "anthropic",
      config: {},
      instanceId: createId("harnessInstance"),
    });
    const session = await adapter.resumeSession(reference, await context(directory));
    const observer = observe(session.events);

    await send(session, "Continue the existing session");
    await session.stop();
    await observer.done;

    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0]?.options.resume).toBe(reference);
    expect(sdk.calls[0]?.options.sessionId).toBeUndefined();
    expect(normalizedTypes(observer.events)).toEqual(["run.failed"]);
    await adapter.close();
  });

  it("does not acknowledge input when transport fails after initialization", async () => {
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        throw new Error("transport failed before the turn began");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);

    await send(session, "Do not acknowledge this early");
    await session.stop();
    await observer.done;

    expect(normalizedTypes(observer.events)).toEqual(["run.failed"]);
    await adapter.close();
  });

  it.each([
    { flag: "CLAUDE_CODE_USE_BEDROCK", provider: "bedrock" },
    { flag: "CLAUDE_CODE_USE_VERTEX", provider: "vertex" },
    { flag: "CLAUDE_CODE_USE_FOUNDRY", provider: "foundry" },
  ] as const)(
    "selects $provider provider credentials without consumer auth",
    async ({ flag, provider }) => {
      const sdk = new FakeSdk((parameters) =>
        scriptedQuery([
          initMessage(providerSessionId(parameters.options), { apiKeySource: "org" }),
          successMessage(providerSessionId(parameters.options), "Done."),
        ]),
      );
      const { adapter, session } = await openSession(sdk, {
        environment: { ANTHROPIC_API_KEY: "" },
        sourceId: provider,
      });
      const observer = observe(session.events);

      await send(session, "Hello");
      expect(sdk.calls[0]?.options.env?.[flag]).toBe("1");
      expect(sdk.calls[0]?.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      await session.stop();
      await observer.done;
      await adapter.close();
    },
  );

  it("rejects superseded provider-instance permission settings", async () => {
    const driver = new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([])),
    });
    await expect(
      driver.create({
        sourceId: "anthropic",
        config: { autoApproveTools: ["Bash"] },
        instanceId: createId("harnessInstance"),
      }),
    ).rejects.toThrow();
    await expect(
      driver.create({
        sourceId: "anthropic",
        config: { disallowedTools: ["Bash"] },
        instanceId: createId("harnessInstance"),
      }),
    ).rejects.toThrow();
    await expect(
      driver.create({
        sourceId: "anthropic",
        config: { permissionMode: "bypassPermissions" },
        instanceId: createId("harnessInstance"),
      }),
    ).rejects.toThrow();
    await expect(
      driver.create({
        sourceId: "anthropic",
        config: { mcpServers: { ambient: { command: "ambient" } } },
        instanceId: createId("harnessInstance"),
      }),
    ).rejects.toThrow();
    await expect(
      driver.create({
        sourceId: "anthropic",
        config: { tools: "claude-code" },
        instanceId: createId("harnessInstance"),
      }),
    ).rejects.toThrow();
  });

  it("does not end an inspection that may be renewing the sign-in, however it was asked to stop", async () => {
    const home = await temporaryDirectory();
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"));
    const write = (accessToken: string, msLeft: number) =>
      writeFile(
        file,
        JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: Date.now() + msLeft } }),
        { mode: 0o600 },
      );
    const allowed: number[] = [];
    const inspect = async (msLeft: number, stop: boolean) => {
      await write("old", msLeft);
      const sdk = new FakeSdk(() => {
        throw new Error("An inspection makes no query");
      });
      const answer = Promise.withResolvers<void>();
      const inspected = sdk.inspectModels;
      sdk.inspectModels = async (options: Options, initializeTimeoutMs?: number) => {
        allowed.push(initializeTimeoutMs!);
        const result = await inspected(options);
        if (stop) await answer.promise;
        return result;
      };
      const canceled = new AbortController();
      const catalog = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk }).inspect({
        config: {},
        environment: { HOME: home },
        providerState: testProviderState(home, "ambient"),
        signal: canceled.signal,
        sourceId: "anthropic",
        workingDirectory: home,
      });
      if (stop) {
        await vi.waitFor(() => expect(sdk.inspections).toHaveLength(1));
        canceled.abort(new Error("The Host went away"));
        await expect(catalog).rejects.toThrow("The Host went away");
        answer.resolve();
      } else await catalog;
      return sdk.inspections[0]!.abortController!.signal;
    };
    vi.useFakeTimers();
    try {
      // Plenty of time left: it ends with its answer.
      const plain = await inspect(3_600_000, false);
      await vi.waitFor(() => expect(plain.aborted).toBe(true));
      expect(allowed.at(-1)).toBe(30_000);
      const answered = await inspect(60_000, false);
      // Renewing too, it is not given up on as early as another.
      expect(allowed.at(-1)).toBe(120_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(answered.aborted).toBe(false);
      await write("new", 8 * 3_600_000);
      await vi.waitFor(() => expect(answered.aborted).toBe(true));
      const stopped = await inspect(60_000, true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stopped.aborted).toBe(false);
      await write("new", 8 * 3_600_000);
      await vi.waitFor(() => expect(stopped.aborted).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports provider-qualified canonical models without duplicate aliases", async () => {
    const sdk = new FakeSdk(
      () => scriptedQuery([]),
      [
        {
          description: "Recommended model",
          displayName: "Default (recommended)",
          resolvedModel: "claude-opus-5[1m]",
          supportedEffortLevels: ["low", "high"],
          supportsEffort: true,
          supportsFastMode: true,
          value: "default",
        },
        {
          description: "Largest model",
          displayName: "Opus (1M context)",
          resolvedModel: "claude-opus-5[1m]",
          supportedEffortLevels: ["low", "high"],
          supportsEffort: true,
          supportsFastMode: true,
          value: "opus[1m]",
        },
        {
          description: "Balanced model",
          displayName: "Sonnet",
          resolvedModel: "claude-sonnet-5",
          // A level a later Claude Code could add, which this SDK's types do not name yet.
          supportedEffortLevels: ["low", "medium", "high", "ultra"] as NonNullable<
            ModelInfo["supportedEffortLevels"]
          >,
          supportsEffort: true,
          value: "sonnet",
        },
        {
          description: "Fastest model",
          displayName: "Haiku",
          resolvedModel: "claude-haiku-4-5",
          supportsEffort: false,
          value: "haiku",
        },
      ],
    );
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const inspectionDirectory = await temporaryDirectory();

    const catalog = await driver.inspect({
      // An older Host may still store the account's own defaults; they are
      // read and dropped, and the engine's recommendation is the default.
      config: { effort: "medium", model: "sonnet" },
      environment: {},
      providerState: testProviderState(inspectionDirectory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "anthropic",
      workingDirectory: inspectionDirectory,
    });

    expect(catalog.status).toBe("ready");
    if (catalog.status !== "ready") throw new Error("Expected a ready Claude inspection");
    expect(catalog.lightModel).toEqual({
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      options: {},
    });
    expect(catalog.firstParty).toBe(true);
    // Every Claude model reads images, so every descriptor declares it.
    expect(catalog.models.every((model) => model.acceptsImages === true)).toBe(true);
    expect(catalog.models).toEqual([
      // The recommended row folds into the model it resolves to, which is
      // what makes that model the default; its own label never names it.
      expect.objectContaining({
        displayName: "Opus (1M context)",
        isDefault: true,
        modelId: "claude-opus-5[1m]",
        options: [
          {
            defaultValue: "default",
            id: "effort",
            label: "Reasoning",
            type: "select",
            values: [
              {
                description: "Claude Code chooses for this model",
                label: "Default",
                value: "default",
              },
              { label: "Low", value: "low" },
              { label: "High", value: "high" },
            ],
          },
          { defaultValue: false, id: "fast", label: "Fast mode", type: "toggle" },
        ],
        providerId: "anthropic",
      }),
      // Levels come from Claude Code as listed, including one this tree has
      // never seen, after the choice that leaves the level to Claude Code.
      expect.objectContaining({
        displayName: "Sonnet",
        isDefault: false,
        modelId: "claude-sonnet-5",
        options: [
          {
            defaultValue: "default",
            id: "effort",
            label: "Reasoning",
            type: "select",
            values: [
              {
                description: "Claude Code chooses for this model",
                label: "Default",
                value: "default",
              },
              { label: "Low", value: "low" },
              { label: "Medium", value: "medium" },
              { label: "High", value: "high" },
              { label: "Ultra", value: "ultra" },
            ],
          },
        ],
        providerId: "anthropic",
      }),
      expect.objectContaining({
        displayName: "Haiku",
        isDefault: false,
        modelId: "claude-haiku-4-5",
        options: [],
      }),
    ]);
    expect(sdk.inspections[0]?.pathToClaudeCodeExecutable).toBe(fakeClaudeExecutable);
    expect(sdk.inspections[0]?.model).toBeUndefined();
    // Inspection is Opensteer's own question, not the person's agent at work: no hook,
    // server or connector of theirs starts for it.
    expect(sdk.inspections[0]).toMatchObject({
      env: {
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      },
      managedSettings: { disableAllHooks: true, disableClaudeAiConnectors: true },
      settings: { disableAllHooks: true },
      // The settings a Run reads, so a router, a model or a command of theirs is what the list
      // shows.
      settingSources: ["user", "project", "local"],
      strictMcpConfig: true,
      tools: [],
    });
  });
});

describe("Claude Code sources", () => {
  const models: readonly ModelInfo[] = [
    {
      description: "Balanced model",
      displayName: "Sonnet",
      supportsEffort: false,
      value: "sonnet",
    },
  ];

  it("is Anthropic's own only while the account and the person's settings both say so", async () => {
    const directory = await temporaryDirectory();
    const firstParty = async (sourceId: string, account: AccountInfo, listed = models) => {
      const sdk = new FakeSdk(() => scriptedQuery([]), listed, account);
      const inspected = await new ClaudeHarnessDriver({
        executable: fakeClaudeExecutable,
        sdk,
      }).inspect({
        config: {},
        environment: {},
        providerState: testProviderState(directory, "ambient"),
        signal: new AbortController().signal,
        sourceId,
        workingDirectory: directory,
      });
      return inspected.status === "ready" ? inspected.firstParty : inspected.status;
    };
    expect(await firstParty("anthropic", { email: "a@example.test" })).toBe(true);
    expect(await firstParty("anthropic", { apiProvider: "firstParty", email: "a" })).toBe(true);
    // CLAUDE_CODE_USE_BEDROCK in the person's settings.
    expect(await firstParty("anthropic", { apiProvider: "bedrock" })).toBe(false);
    expect(await firstParty("anthropic", { apiProvider: "gateway" })).toBe(false);
    expect(await firstParty("bedrock", { apiProvider: "bedrock" })).toBe(false);
    // ANTHROPIC_DEFAULT_OPUS_MODEL for a router: what Claude Code recommends is not Anthropic's.
    const recommended = (resolvedModel: string) => [
      { description: "", displayName: "Default", resolvedModel, value: "default" },
      ...models,
    ];
    const account = { email: "a@example.test" };
    expect(await firstParty("anthropic", account, recommended("glm-5[1m]"))).toBe(false);
    expect(await firstParty("anthropic", account, recommended("claude-opus-5-5"))).toBe(true);
  });

  it("reads each connection's authorisation from the account rather than its label", async () => {
    const directory = await temporaryDirectory();
    const inspection = {
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      workingDirectory: directory,
    } as const;

    const subscription = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, {
        email: "person@example.test",
        subscriptionType: "max",
      }),
    }).inspect({ ...inspection, sourceId: "anthropic" });
    expect(subscription).toMatchObject({
      setupMethods: [
        expect.objectContaining({ methodId: "claude-subscription" }),
        expect.objectContaining({ methodId: "claude-console" }),
        expect.objectContaining({ methodId: "claude-sso" }),
      ],
      connections: [expect.objectContaining({ authKind: "subscription" })],
      status: "ready",
    });

    const apiKey = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, {
        apiKeySource: "ANTHROPIC_API_KEY",
        apiProvider: "firstParty",
        subscriptionType: "none",
      }),
    }).inspect({ ...inspection, sourceId: "anthropic" });
    expect(apiKey).toMatchObject({
      connections: [expect.objectContaining({ authKind: "api-key" })],
      status: "ready",
    });

    const bedrock = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), models, null),
    }).inspect({ ...inspection, sourceId: "bedrock" });
    expect(bedrock).toMatchObject({
      connections: [expect.objectContaining({ authKind: "cloud-identity" })],
      setupMethods: [],
      status: "ready",
    });
  });

  it("names the missing cloud credentials when a cloud route lists no models", async () => {
    const directory = await temporaryDirectory();
    const inspection = {
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      workingDirectory: directory,
    } as const;

    const empty = await new ClaudeHarnessDriver({
      executable: fakeClaudeExecutable,
      sdk: new FakeSdk(() => scriptedQuery([]), [], null),
    }).inspect({ ...inspection, sourceId: "vertex" });
    expect(empty).toEqual({
      connections: [
        {
          authKind: "cloud-identity",
          connectionSlot: "primary",
          label: "Claude Code",
          status: "authentication-required",
        },
      ],
      detail: "No Google Cloud credentials for Vertex AI are available on this computer",
      setupMethods: [],
      status: "authentication-required",
    });

    const failing = new FakeSdk(() => scriptedQuery([]), models, null);
    failing.inspectModels = () => Promise.reject(new Error("Could not load AWS credentials"));
    await expect(
      new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk: failing }).inspect({
        ...inspection,
        sourceId: "bedrock",
      }),
    ).resolves.toMatchObject({
      detail: "No AWS credentials for Amazon Bedrock are available on this computer",
      status: "authentication-required",
    });
  });

  it.each([
    ["503 Service Unavailable", undefined, false],
    ["ETIMEDOUT", undefined, false],
    ["ENETUNREACH", undefined, false],
    ["Could not load credentials from any providers", undefined, true],
    [
      "ExpiredTokenException: The security token included in the request is expired",
      undefined,
      true,
    ],
    [
      "UnrecognizedClientException: The security token included in the request is invalid.",
      undefined,
      true,
    ],
    ["ExpiredTokenException: expired", 503, false],
    ["Could not load AWS credentials", 429, false],
    ["Access denied", 403, false],
    ["Access denied", 401, true],
  ] as const)("Bedrock identity recovery for %s (%s)", async (detail, status, refused) => {
    const directory = await temporaryDirectory();
    const sdk = new FakeSdk(() => scriptedQuery([]), [], null);
    const error = Object.assign(new Error(detail), { $metadata: { httpStatusCode: status } });
    sdk.inspectModels = () => Promise.reject(error);
    const inspection = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk }).inspect({
      config: {},
      environment: {},
      providerState: testProviderState(directory, "ambient"),
      signal: new AbortController().signal,
      sourceId: "bedrock",
      workingDirectory: directory,
    });
    if (refused) {
      await expect(inspection).resolves.toMatchObject({
        status: "authentication-required",
        detail: expect.stringMatching(/AWS credentials/iu),
      });
    } else {
      await expect(inspection).rejects.toBe(error);
    }
  });

  it("reports a cancelled cloud inspection as cancelled, not as a missing identity", async () => {
    const directory = await temporaryDirectory();
    const cancelled = new AbortController();
    cancelled.abort(new Error("Claude inspection canceled"));
    const failing = new FakeSdk(() => scriptedQuery([]), [], null);
    failing.inspectModels = () => Promise.reject(new Error("Claude inspection canceled"));

    await expect(
      new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk: failing }).inspect({
        config: {},
        environment: {},
        providerState: testProviderState(directory, "ambient"),
        signal: cancelled.signal,
        sourceId: "bedrock",
        workingDirectory: directory,
      }),
    ).rejects.toThrow("Claude inspection canceled");
  });

  it("routes a Run through the source's provider, not through a stored provider field", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        initMessage(providerSessionId(parameters.options), { apiKeySource: "org" }),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );
    const { adapter, session } = await openSession(sdk, {
      // A stale stored route must lose to the source the account was added for.
      config: { provider: "anthropic" },
      environment: { ANTHROPIC_API_KEY: "" },
      sourceId: "foundry",
    });
    const observer = observe(session.events);

    await send(session, "Hello");
    expect(sdk.calls[0]?.options.env?.CLAUDE_CODE_USE_FOUNDRY).toBe("1");
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("strips ambient proxy URLs and foreign cloud variables from isolated Anthropic profiles", async () => {
    const directory = await temporaryDirectory();
    const providerHome = join(directory, "isolated-claude");
    await mkdir(providerHome, { recursive: true });
    const providerState = {
      ...testProviderState(providerHome, "isolated"),
      continuationKey: "isolated:anthropic",
    };
    const sdk = new FakeSdk(
      () => scriptedQuery([]),
      [{ description: "Sonnet", displayName: "Claude Sonnet 4.6", value: "claude-sonnet-4-6" }],
      { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty", subscriptionType: "none" },
    );
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const auth = await driver.authenticate(
      {
        config: {},
        environment: {},
        providerState,
        signal: AbortSignal.timeout(5_000),
        sourceId: "anthropic",
        workingDirectory: directory,
      },
      { methodId: "claude-api-key" },
    );
    expect(auth.status).toBe("pending");
    if (auth.status === "pending") {
      await auth.submit?.("sk-ant-isolated-secret");
      await auth.result;
    }

    const inspected = await driver.inspect({
      config: {},
      environment: {
        ANTHROPIC_BASE_URL: "https://ambient-proxy.invalid",
        ANTHROPIC_AUTH_TOKEN: "ambient-proxy-token",
        AWS_PROFILE: "ambient-aws",
        AWS_REGION: "us-west-2",
        ANTHROPIC_FOUNDRY_BASE_URL: "https://ambient.foundry.invalid",
      },
      providerState,
      signal: AbortSignal.timeout(5_000),
      sourceId: "anthropic",
      workingDirectory: directory,
    });
    expect(inspected.status).toBe("ready");
    const capturedEnv = sdk.inspections.at(-1)?.env;
    expect(capturedEnv?.ANTHROPIC_API_KEY).toBe("sk-ant-isolated-secret");
    expect(capturedEnv?.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(capturedEnv?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(capturedEnv?.AWS_PROFILE).toBeUndefined();
    expect(capturedEnv?.AWS_REGION).toBeUndefined();
    expect(capturedEnv?.ANTHROPIC_FOUNDRY_BASE_URL).toBeUndefined();
  });

  it("reports api-key authKind and logoutSupported for an isolated Foundry profile with a stored key", async () => {
    const directory = await temporaryDirectory();
    const providerHome = join(directory, "isolated-foundry");
    await mkdir(providerHome, { recursive: true });
    const providerState = {
      ...testProviderState(providerHome, "isolated"),
      continuationKey: "isolated:foundry",
    };
    const sdk = new FakeSdk(
      () => scriptedQuery([]),
      [{ description: "Sonnet", displayName: "Claude Sonnet 4.6", value: "claude-sonnet-4-6" }],
      { apiProvider: "foundry" },
    );
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const auth = await driver.authenticate(
      {
        config: { foundryResource: "contoso-foundry" },
        environment: {},
        providerState,
        signal: AbortSignal.timeout(5_000),
        sourceId: "foundry",
        workingDirectory: directory,
      },
      { methodId: "claude-api-key" },
    );
    expect(auth.status).toBe("pending");
    if (auth.status === "pending") {
      await auth.submit?.("foundry-secret-key");
      await auth.result;
    }

    const inspected = await driver.inspect({
      config: { foundryResource: "contoso-foundry" },
      environment: {},
      providerState,
      signal: AbortSignal.timeout(5_000),
      sourceId: "foundry",
      workingDirectory: directory,
    });
    expect(inspected.status).toBe("ready");
    if (inspected.status === "ready") {
      expect(inspected.connections?.[0]).toMatchObject({
        authKind: "api-key",
        logoutSupported: true,
        status: "connected",
      });
    }
    const beforeLogoutEnv = sdk.inspections.at(-1)?.env;
    expect(beforeLogoutEnv?.CLAUDE_CODE_USE_FOUNDRY).toBe("1");
    expect(beforeLogoutEnv?.ANTHROPIC_FOUNDRY_API_KEY).toBe("foundry-secret-key");

    await driver.logout({
      config: { foundryResource: "contoso-foundry" },
      environment: {},
      providerState,
      signal: AbortSignal.timeout(5_000),
      sourceId: "foundry",
      workingDirectory: directory,
    });
    const afterLogout = await driver.inspect({
      config: { foundryResource: "contoso-foundry" },
      environment: {},
      providerState,
      signal: AbortSignal.timeout(5_000),
      sourceId: "foundry",
      workingDirectory: directory,
    });
    expect(sdk.inspections.at(-1)?.env?.ANTHROPIC_FOUNDRY_API_KEY).toBeUndefined();
    if (afterLogout.status === "ready") {
      expect(afterLogout.connections?.[0]?.authKind).toBe("cloud-identity");
      expect(afterLogout.connections?.[0]?.logoutSupported).toBeUndefined();
    }
  });
});

interface FakeAuthentication {
  readonly process: ClaudeAuthenticationProcess;
  readonly stdin: PassThrough;
  readonly written: string[];
  exit(code: number | null): void;
}

function fakeAuthentication(
  options: { readonly hold?: boolean; readonly output?: readonly string[] } = {},
): FakeAuthentication {
  const written: string[] = [];
  const stdin = new PassThrough();
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk) => written.push(String(chunk)));
  let settle!: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    settle = resolve;
  });
  return {
    exit: (code) => settle({ code, signal: null }),
    process: {
      child: { stdin },
      exited,
      stderr: (async function* () {})(),
      stdout: (async function* () {
        for (const chunk of options.output ?? []) yield Buffer.from(chunk);
        if (options.hold !== false) await new Promise<void>(() => undefined);
      })(),
      terminate: async () => settle({ code: null, signal: "SIGTERM" }),
    },
    stdin,
    written,
  };
}

function authenticationDriver(authentication: FakeAuthentication): ClaudeHarnessDriver {
  return new ClaudeHarnessDriver({
    executable: fakeClaudeExecutable,
    sdk: {
      query: () => {
        throw new Error("unused");
      },
    },
    spawnAuthenticationProcess: () => authentication.process,
  });
}

describe("Claude subagent transcripts", () => {
  it.each([
    "claude_nested_subagent_model",
    "claude_nested_background_subagent_wake",
    "claude_background_subagent_after_root",
  ])(
    "records every root block of T3 Code's %s recording once, in the order Claude streamed it",
    async (recording) => {
      const frames = await recordedFrames(recording);
      // The root's blocks as its stream carried them: each call where it
      // starts, each thought and text block where it stops.
      const streamed: string[] = [];
      const open = new Map<number, { kind: string; text: string }>();
      for (const frame of frames) {
        if (frame.type !== "stream_event" || frame.parent_tool_use_id) continue;
        const event = frame.event as {
          type: string;
          index?: number;
          content_block?: { type: string; id?: string };
          delta?: { text?: string; thinking?: string };
        };
        if (event.type === "content_block_start" && event.content_block?.type === "tool_use")
          streamed.push(`tool:${event.content_block.id}`);
        else if (event.type === "content_block_start" && event.index !== undefined)
          open.set(event.index, { kind: event.content_block?.type ?? "", text: "" });
        else if (event.type === "content_block_delta" && event.index !== undefined) {
          const block = open.get(event.index);
          if (block) block.text += event.delta?.text ?? event.delta?.thinking ?? "";
        } else if (event.type === "content_block_stop" && event.index !== undefined) {
          const block = open.get(event.index);
          open.delete(event.index);
          if (block?.kind === "text") streamed.push(`message:${block.text}`);
          if (block?.kind === "thinking") streamed.push(`reasoning:${block.text}`);
        }
      }
      expect(streamed.filter((entry) => entry.startsWith("message:")).length).toBeGreaterThan(0);
      expect(streamed.filter((entry) => entry.startsWith("reasoning:")).length).toBeGreaterThan(0);

      const { adapter, session } = await openSession(replayingSdk(frames));
      const observer = observe(session.events);
      try {
        await send(session, "Replay recorded subagents");
        await vi.waitFor(
          () => expect(observer.events.some((event) => event.type === "run.completed")).toBe(true),
          { timeout: 1_000 },
        );
        expect(transcriptOrder(observer.events)).toEqual(streamed);
      } finally {
        await adapter.close();
        await observer.done;
      }
    },
  );

  it.each([
    ["claude_nested_subagent_model", 2, ["NESTED_LEAF_OK"]],
    ["claude_nested_background_subagent_wake", 2, ["ROOT_STARTED", "ROOT_WAKE_DONE"]],
    ["claude_background_subagent_after_root", 1, ["ROOT_STARTED", "ROOT_WAKE_DONE"]],
  ] as const)(
    "replays T3 Code's %s recording through the production driver",
    async (recording, count, expectedReplies) => {
      const sdk = replayingSdk(await recordedFrames(recording));
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      try {
        await send(session, "Replay recorded subagents");
        expect(observer.events.filter((event) => event.type === "run.failed")).toEqual([]);
        await vi.waitFor(
          () => expect(observer.events.some((event) => event.type === "run.completed")).toBe(true),
          { timeout: 1_000 },
        );
        const starts = observer.events.filter((event) => event.type === "node.started");
        expect(starts).toHaveLength(count);
        if (count === 2) expect(starts[1]?.data.parentNodeId).toBe(starts[0]?.data.nodeId);
        expect(replies(observer.events)).toEqual(expectedReplies);
        expect(observer.events.filter((event) => event.type === "node.completed")).toHaveLength(
          count,
        );
        if (recording !== "claude_nested_subagent_model") {
          expect(
            observer.events.some(
              (event) =>
                event.type === "reasoning.completed" &&
                event.data.nodeId === starts[0]?.data.nodeId,
            ),
          ).toBe(true);
          expect(
            observer.events.some(
              (event) =>
                event.type === "node.message" && event.data.nodeId === starts[0]?.data.nodeId,
            ),
          ).toBe(true);
          expect(phases(observer.events)).toContain("background");
        }
        expect(observer.events.filter((event) => event.type === "run.failed")).toEqual([]);
      } finally {
        await adapter.close();
        await observer.done;
      }
    },
  );

  it("buffers exact child and task ids, retains foreground thinking, and repairs nested parents", async () => {
    const sdk = new FakeSdk((parameters) => {
      const id = providerSessionId(parameters.options);
      const earlyChild = message({
        ...assistantMessage(id, [
          { type: "thinking", thinking: "Child reasoning" },
          { type: "text", text: "Child answer" },
        ]),
        parent_tool_use_id: "child-task",
        effort: "high",
      });
      return scriptedQuery([
        initMessage(id),
        earlyChild,
        message({
          type: "system",
          subtype: "task_progress",
          task_id: "child-task",
          description: "Checking the change",
          last_tool_name: "Read",
          usage: {},
          session_id: id,
        }),
        message({
          type: "system",
          subtype: "task_started",
          task_id: "child-task",
          tool_use_id: "child-call",
          parent_task_id: "parent-task",
          task_type: "local_agent",
          description: "Nested child",
          session_id: id,
        }),
        assistantMessage(id, [
          {
            type: "tool_use",
            id: "parent-call",
            name: "Agent",
            input: {
              description: "Parent",
              prompt: "Parent brief",
              model: "sonnet",
              effort: "medium",
            },
          },
        ]),
        message({
          type: "system",
          subtype: "task_started",
          task_id: "parent-task",
          tool_use_id: "parent-call",
          task_type: "local_agent",
          description: "Parent",
          session_id: id,
        }),
        message({
          ...assistantMessage(id, [
            {
              type: "tool_use",
              id: "child-call",
              name: "Agent",
              input: { description: "Nested child", prompt: "Child brief" },
            },
          ]),
          parent_tool_use_id: "parent-call",
        }),
        userMessage(id, [
          { type: "tool_result", tool_use_id: "child-call", content: "Child result" },
          { type: "tool_result", tool_use_id: "parent-call", content: "Parent result" },
        ]),
        successMessage(id, "Root answer"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      await send(session, "Run a child");
      await vi.waitFor(() =>
        expect(observer.events.some((event) => event.type === "run.completed")).toBe(true),
      );
      const starts = observer.events.filter((event) => event.type === "node.started");
      expect(starts).toHaveLength(2);
      const child = starts.find((event) => event.data.originCallId === "child-call")!.data.nodeId;
      const parent = starts.find((event) => event.data.originCallId === "parent-call")!.data.nodeId;
      expect(observer.events).toContainEqual({
        type: "node.updated",
        data: { nodeId: child, parentNodeId: parent },
      });
      expect(observer.events).toContainEqual({
        type: "node.message",
        data: { nodeId: child, text: "Child answer" },
      });
      expect(observer.events).toContainEqual({
        type: "reasoning.completed",
        data: { nodeId: child, blockId: expect.any(String), text: "Child reasoning" },
      });
      expect(
        observer.events.some(
          (event) =>
            event.type === "node.updated" &&
            event.data.nodeId === child &&
            event.data.effort === "high",
        ),
      ).toBe(true);
      expect(
        observer.events.some(
          (event) => event.type === "node.progress" && event.data.nodeId === child,
        ),
      ).toBe(true);
      expect(replies(observer.events)).toEqual(["Root answer"]);
    } finally {
      await adapter.close();
      await observer.done;
    }
  });

  it("retains durable frames for more than 64 children after a burst of uncorrelated deltas", async () => {
    const calls = Array.from({ length: 65 }, (_, index) => `agent-${index}`);
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        for (let index = 0; index < 300; index += 1) {
          yield streamEvent(
            id,
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Working " },
            },
            calls[0],
          );
        }
        yield streamEvent(
          id,
          { type: "message_start", message: { model: "overflowed-stream-model" } },
          calls.at(-1),
        );
        for (const call of calls) {
          yield message({
            ...childAssistantMessage(id, `Reply from ${call}`),
            parent_tool_use_id: call,
          });
        }
        yield assistantMessage(
          id,
          calls.map((call) => ({ type: "tool_use", id: call, name: "Agent", input: {} })),
        );
        yield userMessage(
          id,
          calls.map((call) => ({ type: "tool_result", tool_use_id: call, content: "Done" })),
        );
        yield successMessage(id, "Root done");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      await send(session, "Collect the child replies");
    } finally {
      await adapter.close();
      await observer.done;
    }

    expect(observer.events.filter((event) => event.type === "run.failed")).toEqual([]);
    expect(observer.events.some((event) => event.type === "run.completed")).toBe(true);
    expect(
      observer.events
        .filter((event) => event.type === "node.message")
        .map((event) => event.data.text),
    ).toEqual(calls.map((call) => `Reply from ${call}`));
    expect(observer.events.filter((event) => event.type === "node.completed")).toHaveLength(
      calls.length,
    );
    expect(
      observer.events.some(
        (event) => event.type === "node.updated" && event.data.model === "overflowed-stream-model",
      ),
    ).toBe(false);
  });

  it("keeps only the latest early progress per task and preserves workflow updates and completion", async () => {
    const tasks = ["local_agent", "local_workflow"] as const;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        for (const [index, title] of ["Plan", "Review"].entries()) {
          yield message({
            type: "system",
            subtype: "task_progress",
            task_id: "local_workflow",
            description: "",
            workflow_progress: [{ type: "workflow_phase", index, title }],
            usage: {},
            session_id: id,
          });
        }
        for (let index = 0; index < 300; index += 1) {
          for (const taskId of tasks) {
            yield message({
              type: "system",
              subtype: "task_progress",
              task_id: taskId,
              description: `${taskId} progress ${index}`,
              usage: {},
              session_id: id,
            });
          }
        }
        for (const taskId of tasks) {
          yield message({
            type: "system",
            subtype: "task_notification",
            task_id: taskId,
            status: "completed",
            summary: `${taskId} done`,
            skip_transcript: true,
            session_id: id,
          });
          yield message({
            type: "system",
            subtype: "task_started",
            task_id: taskId,
            tool_use_id: `${taskId}-call`,
            task_type: taskId,
            description: taskId,
            session_id: id,
          });
        }
        yield successMessage(id, "Root reply");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      await send(session, "Run two tasks");
      await observer.waitFor("run.completed");
      expect(
        observer.events
          .filter((event) => event.type === "node.progress")
          .map((event) => event.data.text),
      ).toEqual(tasks.map((taskId) => `${taskId} progress 299`));
      expect(observer.events).toContainEqual({
        type: "node.updated",
        data: { nodeId: expect.any(String), phases: ["Plan", "Review"] },
      });
      expect(
        observer.events
          .filter((event) => event.type === "node.completed")
          .map((event) => event.data.result),
      ).toEqual(tasks.map((taskId) => `${taskId} done`));
    } finally {
      await adapter.close();
      await observer.done;
    }
  });

  it("replays a task notification that overtook its launch without reopening the finished child", async () => {
    const sdk = new FakeSdk((parameters) => {
      const id = providerSessionId(parameters.options);
      return scriptedQuery([
        initMessage(id),
        message({
          type: "system",
          subtype: "task_notification",
          task_id: "early-task",
          status: "completed",
          summary: "Child summary",
          session_id: id,
        }),
        message({
          ...childAssistantMessage(id, "Child transcript"),
          parent_tool_use_id: "early-call",
        }),
        message({
          type: "system",
          subtype: "task_started",
          task_id: "early-task",
          tool_use_id: "early-call",
          task_type: "local_agent",
          description: "Early child",
          session_id: id,
        }),
        assistantMessage(id, [
          {
            type: "tool_use",
            id: "early-call",
            name: "Agent",
            input: { description: "Early child" },
          },
        ]),
        successMessage(id, "Root reply"),
      ]);
    });
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      await send(session, "Replay early completion");
      await vi.waitFor(() =>
        expect(observer.events.some((event) => event.type === "run.completed")).toBe(true),
      );
      const starts = observer.events.filter((event) => event.type === "node.started");
      expect(starts).toHaveLength(1);
      expect(observer.events).toContainEqual({
        type: "node.message",
        data: { nodeId: starts[0]!.data.nodeId, text: "Child transcript" },
      });
      expect(
        observer.events
          .filter((event) => event.type === "node.completed")
          .map((event) => ({ status: event.data.status, result: event.data.result })),
      ).toEqual([{ status: "completed", result: "Child summary" }]);
      expect(replies(observer.events)).toEqual(["Root reply"]);
    } finally {
      await adapter.close();
      await observer.done;
    }
  });

  it("attributes a child's question when its exact report arrives and leaves an unknown agent with the Run", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let asked: Promise<PermissionResult | null> | undefined;
    let unknown: Promise<PermissionResult | null> | undefined;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        const id = providerSessionId(parameters.options);
        yield initMessage(id);
        yield assistantMessage(id, [
          {
            type: "tool_use",
            id: "child-call",
            name: "Agent",
            input: { description: "Question asker" },
          },
        ]);
        asked = parameters.options.canUseTool!(
          "AskUserQuestion",
          {
            questions: [
              {
                question: "Where?",
                header: "Place",
                options: [{ label: "Here", description: "Use here" }],
              },
            ],
          },
          { ...permissionOptions("child-question"), agentID: "child-task" },
        );
        yield message({
          type: "system",
          subtype: "task_started",
          task_id: "child-task",
          tool_use_id: "child-call",
          task_type: "local_agent",
          description: "Question asker",
          session_id: id,
        });
        await asked;
        unknown = parameters.options.canUseTool!(
          "Bash",
          { command: "echo unknown" },
          { ...permissionOptions("unknown-call"), agentID: "unrelated-agent" },
        );
        await vi.advanceTimersByTimeAsync(2_000);
        await unknown;
        yield successMessage(id, "Root done");
      }),
    );
    const { adapter, session } = await openSession(sdk);
    const observer = observe(session.events);
    try {
      const run = send(session, "Ask a child");
      await vi.waitFor(() =>
        expect(observer.events.filter((event) => event.type === "request.opened")).toHaveLength(1),
      );
      const node = observer.events.find((event) => event.type === "node.started")!;
      const request = observer.events.find((event) => event.type === "request.opened")!;
      expect(request.data.request).toMatchObject({
        originatingNodeId: node.data.nodeId,
        callId: "child-question",
      });
      await session.resolveRequest(request.data.request.id, {
        kind: "form",
        answers: { question_1: ["Here"] },
      });
      await vi.waitFor(() =>
        expect(observer.events.filter((event) => event.type === "request.opened")).toHaveLength(2),
      );
      const second = observer.events.filter((event) => event.type === "request.opened")[1]!;
      expect(second.data.request.originatingNodeId).toBeUndefined();
      await session.resolveRequest(second.data.request.id, {
        kind: "choice",
        optionId: "allow-once",
      });
      await run;
      expect(await asked).toMatchObject({ behavior: "allow" });
      expect(await unknown).toMatchObject({ behavior: "allow" });
    } finally {
      vi.useRealTimers();
      await adapter.close();
      await observer.done;
    }
  });

  it.each(["local_agent", "local_workflow"])(
    "stops one Claude %s with SDK confirmation while its sibling and Run continue",
    async (taskType) => {
      const cancelled = new Gate();
      const finish = new Gate();
      const stopped: string[] = [];
      const sdk = new FakeSdk((parameters) => {
        const id = providerSessionId(parameters.options);
        const inner = generatedQuery(async function* () {
          yield initMessage(id);
          for (const task of ["target", "sibling"])
            yield message({
              type: "system",
              subtype: "task_started",
              task_id: task,
              tool_use_id: `${task}-call`,
              task_type: task === "target" ? taskType : "local_agent",
              description: task,
              session_id: id,
            });
          await cancelled.reached;
          yield message({
            type: "system",
            subtype: "task_notification",
            task_id: "target",
            tool_use_id: "target-call",
            status: "stopped",
            summary: "Stopped",
            session_id: id,
          });
          await finish.reached;
          yield message({
            type: "system",
            subtype: "task_notification",
            task_id: "sibling",
            tool_use_id: "sibling-call",
            status: "completed",
            summary: "Sibling result",
            session_id: id,
          });
          yield successMessage(id, "Root result");
        });
        return {
          ...inner,
          async stopTask(taskId) {
            stopped.push(taskId);
            cancelled.open();
          },
          close() {
            cancelled.open();
            finish.open();
            inner.close();
          },
        };
      });
      const { adapter, session } = await openSession(sdk);
      const observer = observe(session.events);
      try {
        const run = send(session, "Run two children");
        await vi.waitFor(() =>
          expect(
            observer.events.filter(
              (event) => event.type === "node.updated" && event.data.stopSupported,
            ),
          ).toHaveLength(2),
        );
        const target = observer.events.find(
          (event) => event.type === "node.started" && event.data.title === "target",
        );
        if (target?.type !== "node.started") throw new Error("Target node was not started");
        await session.stopNode!(target.data.nodeId);
        await vi.waitFor(() =>
          expect(observer.events).toContainEqual({
            type: "node.completed",
            data: {
              nodeId: target.data.nodeId,
              status: "interrupted",
              result: "Stopped",
              usage: null,
            },
          }),
        );
        expect(stopped).toEqual(["target"]);
        expect(observer.events.filter((event) => event.type === "node.completed")).toHaveLength(1);
        expect(
          observer.events.some(
            (event) => event.type === "run.completed" || event.type === "run.interrupted",
          ),
        ).toBe(false);
        await expect(session.stopNode!(target.data.nodeId)).rejects.toThrow("no stoppable task");
        finish.open();
        await run;
        expect(
          observer.events
            .filter((event) => event.type === "node.completed")
            .map((event) => event.data.status),
        ).toEqual(["interrupted", "completed"]);
      } finally {
        cancelled.open();
        finish.open();
        await session.stop();
        await adapter.close();
        await observer.done;
      }
    },
  );

  it.each([false, true])(
    "projects workflow phases, retries, terminal-first members, and post-turn progress (stop=%s)",
    async (stop) => {
      const launched = new Gate();
      const finish = new Gate();
      const stopped: string[] = [];
      let profile: string | undefined;
      let cwd: string | undefined;
      const sdk = new FakeSdk((parameters) => {
        const id = providerSessionId(parameters.options);
        const inner = generatedQuery(async function* () {
          yield initMessage(id, { tools: ["Workflow"] });
          const root = workflowSessionRoot(profile!, await realpath(cwd!), id);
          const transcriptDir = join(root, "workflows", "wf");
          await mkdir(transcriptDir, { recursive: true });
          const transcript =
            [
              { type: "attachment", uuid: "bookkeeping" },
              { type: "user", isMeta: true, uuid: "meta", message: { content: "Hidden" } },
              {
                type: "assistant",
                uuid: "thinking",
                effort: "xhigh",
                message: {
                  id: "answer",
                  model: "claude-opus-5",
                  content: [
                    { type: "thinking", thinking: "Member thinking" },
                    { type: "text", text: "Member introduction" },
                  ],
                },
              },
              {
                type: "assistant",
                uuid: "tool",
                message: {
                  id: "answer",
                  content: [
                    {
                      type: "tool_use",
                      id: "member-tool",
                      name: "Read",
                      input: { file_path: "package.json" },
                    },
                  ],
                },
              },
              ...(!stop
                ? [
                    {
                      type: "user",
                      uuid: "result",
                      message: {
                        content: [
                          {
                            type: "tool_result",
                            tool_use_id: "member-tool",
                            content: "Read contents",
                          },
                        ],
                      },
                    },
                  ]
                : []),
              {
                type: "assistant",
                uuid: "reply",
                message: { id: "answer", content: [{ type: "text", text: "Member final answer" }] },
              },
            ]
              .map((line) => JSON.stringify(line))
              .join("\n") + "\n";
          await writeFile(join(transcriptDir, "agent-a1.jsonl"), transcript);
          yield assistantMessage(id, [
            {
              type: "tool_use",
              id: "workflow-call",
              name: "Workflow",
              input: { script: "alpha.js" },
            },
          ]);
          await parameters.options.canUseTool!(
            "Workflow",
            { script: "alpha.js" },
            permissionOptions("workflow-call"),
          );
          yield message({
            type: "system",
            subtype: "task_started",
            task_id: "workflow-task",
            tool_use_id: "workflow-call",
            task_type: "local_workflow",
            workflow_name: "Alpha workflow",
            description: "Run Alpha",
            session_id: id,
          });
          yield message({
            ...userMessage(id, [
              {
                type: "tool_result",
                tool_use_id: "workflow-call",
                content: `Transcript dir: ${transcriptDir}`,
              },
            ]),
            tool_use_result: { taskType: "local_workflow", runId: "wf", transcriptDir },
          });
          const progress = (entries: readonly unknown[]) =>
            message({
              type: "system",
              subtype: "task_progress",
              task_id: "workflow-task",
              tool_use_id: "workflow-call",
              description: "Alpha",
              workflow_progress: entries,
              usage: {},
              session_id: id,
            });
          yield progress([
            { type: "workflow_phase", index: 1, title: "Review" },
            {
              type: "workflow_agent",
              index: 1,
              label: "Reviewer",
              agentId: "a1",
              phaseIndex: 1,
              model: "claude-opus-5",
              state: "start",
              attempt: 1,
            },
            {
              type: "workflow_agent",
              index: 2,
              label: "Already done",
              agentId: "a2",
              phaseIndex: 1,
              state: "done",
              resultPreview: "Terminal summary",
            },
          ]);
          await parameters.options.canUseTool!(
            "Bash",
            { command: "echo member" },
            { ...permissionOptions("member-shell"), agentID: "a1" },
          );
          yield successMessage(id, "Workflow launched; work continues");
          launched.open();
          await finish.reached;
          if (stop) return;
          yield progress([
            {
              type: "workflow_agent",
              index: 1,
              label: "Reviewer retry",
              phaseIndex: 1,
              state: "start",
              attempt: 2,
            },
          ]);
          yield progress([
            {
              type: "workflow_agent",
              index: 1,
              label: "Stale retry",
              state: "done",
              attempt: 1,
              resultPreview: "Stale",
            },
          ]);
          yield progress([
            {
              type: "workflow_agent",
              index: 1,
              label: "Reviewer retry",
              state: "done",
              attempt: 2,
              resultPreview: "Retry result",
            },
          ]);
          yield message({
            type: "system",
            subtype: "task_notification",
            task_id: "workflow-task",
            tool_use_id: "workflow-call",
            status: "completed",
            summary: "Workflow done",
            ambient: true,
            skip_transcript: true,
            session_id: id,
          });
        });
        return {
          ...inner,
          close() {
            finish.open();
            inner.close();
          },
          async stopTask(taskId) {
            stopped.push(taskId);
            finish.open();
          },
        };
      });
      const { adapter, context, session } = await openSession(sdk, {
        accessMode: "approval-required",
      });
      profile = context.environment.CLAUDE_CONFIG_DIR;
      cwd = context.workspacePath;
      const observer = observe(session.events);
      try {
        const run = send(session, "Run the workflow");
        await vi.waitFor(() =>
          expect(observer.events.filter((event) => event.type === "request.opened")).toHaveLength(
            1,
          ),
        );
        const launchRequest = observer.events.find((event) => event.type === "request.opened")!.data
          .request;
        expect(launchRequest.originatingNodeId).toBeUndefined();
        expect(launchRequest.callId).toBe("workflow-call");
        await session.resolveRequest(launchRequest.id, { kind: "choice", optionId: "allow-once" });
        await vi.waitFor(() =>
          expect(observer.events.filter((event) => event.type === "request.opened")).toHaveLength(
            2,
          ),
        );
        const memberRequest = observer.events.filter((event) => event.type === "request.opened")[1]!
          .data.request;
        const memberNode = observer.events.filter((event) => event.type === "node.started")[1]!.data
          .nodeId;
        expect(memberRequest).toMatchObject({
          callId: "member-shell",
          originatingNodeId: memberNode,
          originatingRunId: launchRequest.originatingRunId,
          originatingThreadId: context.threadId,
        });
        await session.resolveRequest(memberRequest.id, { kind: "choice", optionId: "allow-once" });
        await vi.waitFor(() =>
          expect(
            observer.events.some(
              (event) => event.type === "run.phase" && event.data.phase === "background",
            ),
          ).toBe(true),
        );
        await launched.reached;
        expect(observer.events.some((event) => event.type === "run.completed")).toBe(false);
        const starts = observer.events.filter((event) => event.type === "node.started");
        expect(starts.map((event) => event.data.kind)).toEqual([
          "workflow",
          "subagent",
          "subagent",
        ]);
        expect(starts.slice(1).map((event) => event.data.parentNodeId)).toEqual([
          starts[0]!.data.nodeId,
          starts[0]!.data.nodeId,
        ]);
        expect(starts.slice(1).map((event) => event.data.phaseIndex)).toEqual([0, 0]);
        expect(observer.events).toContainEqual({
          type: "node.updated",
          data: { nodeId: starts[0]!.data.nodeId, phases: ["Review"] },
        });
        const member = starts[1]!.data.nodeId;
        expect(
          observer.events
            .filter((event) => event.type === "node.message")
            .map((event) => event.data.text),
        ).toEqual(["Member introduction", "Member final answer"]);
        expect(observer.events).toContainEqual({
          type: "reasoning.completed",
          data: { nodeId: member, blockId: "thinking:thinking:0", text: "Member thinking" },
        });
        expect(
          observer.events.some(
            (event) =>
              event.type === "node.updated" &&
              event.data.nodeId === member &&
              event.data.effort === "xhigh",
          ),
        ).toBe(true);
        expect(
          observer.events.some(
            (event) =>
              event.type === "node.completed" &&
              event.data.nodeId === starts[2]!.data.nodeId &&
              event.data.result === "Terminal summary",
          ),
        ).toBe(true);
        if (stop) await session.interrupt();
        else finish.open();
        await run;
        await vi.waitFor(() =>
          expect(observer.events.filter((event) => event.type === "node.completed")).toHaveLength(
            stop ? 3 : 4,
          ),
        );
        expect(replies(observer.events)).toEqual(["Workflow launched; work continues"]);
        expect(stopped).toEqual(stop ? ["workflow-task"] : []);
        if (stop) {
          expect(
            observer.events
              .filter((event) => event.type === "node.completed")
              .find((event) => event.data.nodeId === member)!.data.status,
          ).toBe("interrupted");
          expect(observer.events).toContainEqual({
            type: "tool.completed",
            data: {
              callId: "member-tool",
              nodeId: member,
              isError: true,
              outcome: "cancelled",
              output: normalizeToolOutput("Claude subagent ended before this tool returned"),
            },
          });
        } else {
          const allStarts = observer.events.filter((event) => event.type === "node.started");
          expect(allStarts).toHaveLength(4);
          expect(allStarts[3]!.data.nodeId).not.toBe(member);
          expect(allStarts[3]!.data.parentNodeId).toBe(starts[0]!.data.nodeId);
          expect(
            observer.events
              .filter((event) => event.type === "node.completed")
              .map((event) => event.data.result),
          ).not.toContain("Stale");
        }
        expect(JSON.stringify(observer.events)).not.toContain(profile!);
      } finally {
        finish.open();
        await adapter.close();
        await observer.done;
      }
    },
  );
});

type ClaudeQueryParameters = Parameters<ClaudeAgentSdk["query"]>[0];

class FakeSdk implements ClaudeAgentSdk {
  readonly calls: ClaudeQueryParameters[] = [];
  readonly inspections: Options[] = [];
  readonly #factory: (parameters: ClaudeQueryParameters) => ClaudeQueryHandle;
  readonly #models: readonly ModelInfo[];
  readonly #account: AccountInfo | null;

  constructor(
    factory: (parameters: ClaudeQueryParameters) => ClaudeQueryHandle,
    models: readonly ModelInfo[] = [],
    /** `null` models a Runner whose Claude Code is not signed in. */
    account: AccountInfo | null = { email: "person@example.test", subscriptionType: "max" },
  ) {
    this.#factory = factory;
    this.#models = models;
    this.#account = account;
  }

  inspectModels = (options: Options) => {
    this.inspections.push(options);
    return Promise.resolve({ account: this.#account ?? undefined, models: this.#models });
  };

  query(parameters: ClaudeQueryParameters): ClaudeQueryHandle {
    this.calls.push(parameters);
    return this.#factory(parameters);
  }
}

function streamingPrompt(parameters: ClaudeQueryParameters): AsyncIterable<SDKUserMessage> {
  if (typeof parameters.prompt === "string") {
    throw new Error("Claude harness must open the query with a streaming prompt");
  }
  return parameters.prompt;
}

function userInput(
  text: string,
  options: {
    readonly currentRunContext?: string;
    readonly origin?: SDKUserMessage["origin"];
    readonly priority?: SDKUserMessage["priority"];
    readonly shouldQuery?: boolean;
  } = {},
): SDKUserMessage {
  return {
    message: {
      content: [
        ...(options.currentRunContext
          ? [
              {
                text: `Opensteer current Run context — computer inventory:\n${options.currentRunContext}`,
                type: "text" as const,
              },
            ]
          : []),
        { text, type: "text" },
      ],
      role: "user",
    },
    origin: options.origin ?? { kind: "human" },
    parent_tool_use_id: null,
    ...(options.priority ? { priority: options.priority } : {}),
    shouldQuery: options.shouldQuery ?? true,
    session_id: "",
    timestamp: testInputCreatedAt,
    type: "user",
    // Every message carries a client uuid each result reports consuming.
    uuid: expect.any(String) as NonNullable<SDKUserMessage["uuid"]>,
  };
}

function steering(session: HarnessSession): NonNullable<HarnessSession["steer"]> {
  if (!session.steer) throw new Error("Claude session must advertise steering");
  return session.steer.bind(session);
}

function permissionOptions(id: string) {
  return {
    requestId: id,
    signal: new AbortController().signal,
    toolUseID: id,
  };
}

class Gate {
  readonly reached: Promise<void>;
  #open: () => void = () => undefined;

  constructor() {
    this.reached = new Promise<void>((resolveReached) => {
      this.#open = resolveReached;
    });
  }

  open(): void {
    this.#open();
  }
}

it("uses the native fork boundary without resuming the original Claude session", async () => {
  const reference = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const forkSession = vi.fn(async () => ({ sessionId }));
  const sdk = Object.assign(new FakeSdk(() => scriptedQuery([])), { forkSession });
  const { adapter, context, session } = await openSession(sdk);
  try {
    const fork = await adapter.startSession({ ...context, nativeFork: { reference, turnId } });
    expect(fork.providerSessionReference).toBe(sessionId);
    expect(forkSession).toHaveBeenCalledWith(reference, {
      dir: context.workspacePath,
      upToMessageId: turnId,
    });
    await fork.stop();
    await session.stop();
  } finally {
    await adapter.close();
  }
});
async function openSession(
  sdk: ClaudeAgentSdk,
  overrides: {
    readonly accessMode?: HarnessSessionContext["accessMode"];
    readonly additionalWritableDirectory?: string;
    readonly config?: unknown;
    readonly environment?: Readonly<Record<string, string>>;
    readonly history?: readonly Message[];
    readonly machineAccessNotice?: string;
    readonly modelSelection?: HarnessSessionContext["modelSelection"];
    readonly personalContext?: boolean;
    /** Defaults to `personalContext`: the person's own task unless a test says otherwise. */
    readonly personLineage?: boolean;
    readonly providerStateKind?: "ambient" | "isolated";
    readonly sourceId?: string;
    readonly wrapProcessLaunch?: HarnessSessionContext["wrapProcessLaunch"];
  } = {},
): Promise<{
  adapter: HarnessAdapter;
  context: HarnessSessionContext;
  session: HarnessSession;
}> {
  const directory = await temporaryDirectory();
  const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
  const harnessInstanceId = createId("harnessInstance");
  const adapter = await driver.create({
    config: overrides.config ?? {},
    instanceId: harnessInstanceId,
    sourceId: overrides.sourceId ?? "anthropic",
  });
  const baseContext = await context(
    directory,
    overrides.environment,
    overrides.history,
    harnessInstanceId,
    overrides.providerStateKind,
    overrides.additionalWritableDirectory,
  );
  const sessionContext: HarnessSessionContext = {
    ...baseContext,
    imageStore: createToolImageStore(directory),
    accessMode: overrides.accessMode ?? baseContext.accessMode,
    machineAccessNotice: overrides.machineAccessNotice ?? noComputersNotice,
    modelSelection: overrides.modelSelection ?? baseContext.modelSelection,
    personalContext: overrides.personalContext ?? baseContext.personalContext,
    personLineage:
      overrides.personLineage ?? overrides.personalContext ?? baseContext.personLineage,
    wrapProcessLaunch: overrides.wrapProcessLaunch ?? baseContext.wrapProcessLaunch,
  };
  const session = await adapter.startSession(sessionContext);
  return { adapter, context: sessionContext, session };
}

async function context(
  workspacePath: string,
  environment: Readonly<Record<string, string>> = {},
  history: readonly Message[] = [],
  harnessInstanceId = createId("harnessInstance"),
  providerStateKind: "ambient" | "isolated" = "ambient",
  additionalWritableDirectory?: string,
): Promise<HarnessSessionContext> {
  await mkdir(join(workspacePath, "bundled-skills"), { recursive: true });
  await writeFile(
    join(workspacePath, "bundled-skills", "SKILL.md"),
    "---\nname: projects\ndescription: Test.\n---\n",
  );
  const threadId = createId("thread");
  // The Runner creates the per-Thread directory before the session starts.
  const threadStateDirectory = join(workspacePath, "state", "threads", threadId);
  await mkdir(threadStateDirectory, { recursive: true });
  return {
    accessMode: "full-access",
    personalContext: false,
    personLineage: false,
    machineAccessNotice: noComputersNotice,
    agentTools: {
      tools: [
        "host_only_tool",
        ...agentTools.filter((tool) => tool.callers.includes("run")).map(({ name }) => name),
      ],
      toolsRevision: "test-tools-v1",
      instructions: "Host Opensteer instructions",
      skills: ["opensteer:plugins"],
      token: "test-agent-tools-token",
      url: "https://host.example/internal/v1/mcp",
    },

    commandEnvironment: {},
    environment: {
      ANTHROPIC_API_KEY: "os_secret_api",
      CLAUDE_CONFIG_DIR: join(workspacePath, ".claude-user"),
      ...environment,
    },
    environmentId: createId("environment"),
    harnessInstanceId,
    history,
    historyWindow: {
      byteCount: Buffer.byteLength(JSON.stringify(history), "utf8"),
      hasEarlier: false,
      itemCount: history.length,
    },
    instructions: "Follow workspace policy.",
    platformGuide: "Opensteer platform guide.",
    providerState: testProviderState(workspacePath, providerStateKind),
    modelSelection: ModelSelectionSchema.parse({
      modelId: "sonnet",
      options: { effort: "high" },
      providerId: "anthropic",
    }),
    signal: new AbortController().signal,
    skills: {
      skills: [
        {
          plugin: "opensteer",
          localName: "projects",
          fullName: "opensteer:projects",
          path: join(workspacePath, "bundled-skills"),
        },
      ],
    },
    threadId,
    threadStateDirectory,
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [
      workspacePath,
      ...(additionalWritableDirectory ? [join(workspacePath, additionalWritableDirectory)] : []),
    ],
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-claude-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function testProviderState(directory: string, kind: "ambient" | "isolated") {
  const providerHomeDirectory =
    kind === "isolated" ? join(directory, "profile", "provider-home") : undefined;
  return {
    continuationKey: `test:${directory}:${kind}`,
    kind,
    privateStateRoot: join(directory, "state"),
    providerHomeDirectory,
    store: {
      directory: providerHomeDirectory ?? join(directory, "state", "store"),
      id: "store-fixture",
    },
  } as const;
}

async function send(session: HarnessSession, text: string): Promise<void> {
  await session.execute({
    environment: {},
    inputs: [humanInput(text)],
    context: noThreadContext,
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    requestedBy: createId("user"),
    runId: createId("run"),
    signal: new AbortController().signal,
  });
}

function humanInput(text: string): HarnessInput {
  return {
    author: {
      displayName: "Test user",
      kind: "human",
      principalId: "test-principal",
    },
    content: [{ text, type: "text" }],
    createdAt: testInputCreatedAt,
    kind: "input",
    messageId: createId("message"),
  };
}

function historyMessage(text: string, sequence: string): Message {
  return {
    author: {
      displayName: "Test user",
      kind: "human",
      principalId: "test-principal",
    },
    content: [{ text, type: "text" }],
    createdAt: testInputCreatedAt,
    id: createId("message"),
    kind: "input",
    runId: null,
    sequence: sequence as Message["sequence"],
    threadId: createId("thread"),
  };
}

function agentInput(text: string): HarnessInput {
  return {
    author: {
      displayName: "Research agent",
      kind: "agent",
      runId: createId("run"),
      threadId: testAgentThreadId,
    },
    content: [{ text, type: "text" }],
    createdAt: testInputCreatedAt,
    kind: "input",
    messageId: createId("message"),
  };
}

function triggerInput(
  text: string,
  source: "manual" | "schedule" | "webhook" = "schedule",
): HarnessInput {
  return {
    author: {
      displayName: "Fare watch",
      kind: "trigger",
      occurrenceId: createId("triggerOccurrence"),
      source,
      triggerId: createId("trigger"),
    },
    content: [{ text, type: "text" }],
    createdAt: testInputCreatedAt,
    kind: "input",
    messageId: createId("message"),
  };
}

function scriptedQuery(messages: readonly SDKMessage[]): ClaudeQueryHandle {
  return generatedQuery(async function* () {
    for (const providerMessage of messages) yield providerMessage;
  });
}

function generatedQuery(factory: () => AsyncGenerator<SDKMessage, void>): ClaudeQueryHandle {
  let generator: AsyncGenerator<SDKMessage, void> | undefined;
  return {
    [Symbol.asyncIterator]() {
      generator ??= factory();
      return generator;
    },
    close() {
      void generator?.return();
    },
    interrupt: () => Promise.resolve(undefined),
    stopTask: () => Promise.resolve(),
  };
}

function blockingQuery(initial: SDKMessage): ClaudeQueryHandle {
  let release: (() => void) | undefined;
  let closed = false;
  const wait = new Promise<void>((resolveWait) => {
    release = resolveWait;
  });
  return {
    async *[Symbol.asyncIterator]() {
      yield initial;
      await wait;
      if (closed) throw new Error("query closed");
    },
    close() {
      closed = true;
      release?.();
    },
    interrupt: () => Promise.resolve(undefined),
    stopTask: () => Promise.resolve(),
  };
}

function providerSessionId(options: Options): string {
  const id = options.resume ?? options.sessionId;
  if (!id) throw new Error("Test query did not receive a provider session id");
  return id;
}

function initMessage(
  sessionId: string,
  overrides: Readonly<Record<string, unknown>> = {},
): SDKMessage {
  return message({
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
    tools: [
      "AskUserQuestion",
      "Bash",
      "Edit",
      "Glob",
      "Grep",
      "NotebookEdit",
      "Read",
      "Skill",
      "ToolSearch",
      "Write",
    ],
    type: "system",
    uuid: randomProviderUuid(),
    ...overrides,
  });
}

function assistantMessage(
  sessionId: string,
  content: readonly unknown[],
  messageId = "msg_test",
): SDKMessage {
  return message({
    message: {
      content,
      id: messageId,
      model: "sonnet",
      role: "assistant",
      stop_reason: "tool_use",
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    type: "assistant",
    uuid: randomProviderUuid(),
  });
}

function childAssistantMessage(sessionId: string, text: string): SDKMessage {
  return message({
    message: {
      content: [{ text, type: "text" }],
      id: "msg_child",
      model: "sonnet",
      role: "assistant",
      stop_reason: "end_turn",
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: "agent-tool-1",
    session_id: sessionId,
    type: "assistant",
    uuid: randomProviderUuid(),
  });
}

function streamEvent(
  sessionId: string,
  event: unknown,
  parentToolUseId: string | null = null,
): SDKMessage {
  return message({
    event,
    parent_tool_use_id: parentToolUseId,
    session_id: sessionId,
    type: "stream_event",
    uuid: randomProviderUuid(),
  });
}

/**
 * A text or thinking block as Claude streams it: the `assistant` message that
 * restates the finished block arrives before the block's stop.
 */
function streamedBlock(
  sessionId: string,
  index: number,
  kind: "text" | "thinking",
  chunks: readonly string[],
  parentToolUseId: string | null = null,
  messageId?: string,
): SDKMessage[] {
  const text = chunks.join("");
  const block =
    kind === "text" ? { text, type: "text" } : { signature: "", thinking: text, type: "thinking" };
  return [
    streamEvent(
      sessionId,
      {
        content_block:
          kind === "text" ? { text: "", type: "text" } : { thinking: "", type: "thinking" },
        index,
        type: "content_block_start",
      },
      parentToolUseId,
    ),
    ...chunks.map((chunk) =>
      streamEvent(
        sessionId,
        {
          delta:
            kind === "text"
              ? { text: chunk, type: "text_delta" }
              : { thinking: chunk, type: "thinking_delta" },
          index,
          type: "content_block_delta",
        },
        parentToolUseId,
      ),
    ),
    ...(parentToolUseId ? [] : [assistantMessage(sessionId, [block], messageId)]),
    streamEvent(sessionId, { index, type: "content_block_stop" }, parentToolUseId),
  ];
}

/** A recorded Claude stream, without its header line. */
async function recordedFrames(recording: string): Promise<Record<string, unknown>[]> {
  return (await readFile(new URL(`./fixtures/${recording}.ndjson`, import.meta.url), "utf8"))
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Replays a recorded stream as the session's own query. */
function replayingSdk(frames: readonly Record<string, unknown>[]): FakeSdk {
  return new FakeSdk((parameters) =>
    scriptedQuery(
      frames
        .filter((frame) => frame.subtype !== "hook_started" && frame.subtype !== "hook_response")
        .map((frame) => {
          const sessionId = providerSessionId(parameters.options);
          if (frame.type === "system" && frame.subtype === "init") return initMessage(sessionId);
          return message({ ...frame, session_id: sessionId });
        }),
    ),
  );
}

/** A streamed block whose `assistant` restatement arrives after the block's stop. */
function copiedAfterStop(frames: readonly SDKMessage[]): SDKMessage[] {
  return [...frames.slice(0, -2), frames.at(-1)!, frames.at(-2)!];
}

/** The start of a root API message Claude streams. */
function messageStart(sessionId: string, messageId = "msg_test"): SDKMessage {
  return streamEvent(sessionId, {
    message: { id: messageId, role: "assistant" },
    type: "message_start",
  });
}

/**
 * The end of a root API message: its stop reason, or none when the CLI
 * closes an attempt it abandoned.
 */
function messageEnd(sessionId: string, stopReason: string | null): SDKMessage[] {
  return [
    streamEvent(sessionId, {
      delta: { stop_reason: stopReason, stop_sequence: null },
      type: "message_delta",
      usage: { output_tokens: 1 },
    }),
    streamEvent(sessionId, { type: "message_stop" }),
  ];
}

/** The root's durable record in order: thoughts, prose segments, and each call's first start. */
function transcriptOrder(events: readonly HarnessEvent[]): string[] {
  const started = new Set<string>();
  return events.flatMap((event) => {
    if (event.type === "reasoning.completed" && !event.data.nodeId)
      return [`reasoning:${event.data.text}`];
    if (event.type === "assistant.message") return [`message:${replies([event]).join("")}`];
    if (event.type !== "tool.started" || event.data.nodeId || started.has(event.data.callId))
      return [];
    started.add(event.data.callId);
    return [`tool:${event.data.callId}`];
  });
}

/** A root tool call as Claude streams it, then its result. */
function streamedToolCall(sessionId: string, index: number, callId: string): SDKMessage[] {
  const block = { id: callId, input: { file_path: "README.md" }, name: "Read", type: "tool_use" };
  return [
    streamEvent(sessionId, {
      content_block: { ...block, input: {} },
      index,
      type: "content_block_start",
    }),
    assistantMessage(sessionId, [block]),
    streamEvent(sessionId, { index, type: "content_block_stop" }),
    userMessage(sessionId, [{ content: "file", tool_use_id: callId, type: "tool_result" }]),
  ];
}

function userMessage(sessionId: string, content: readonly unknown[]): SDKMessage {
  return message({
    message: { content, role: "user" },
    parent_tool_use_id: null,
    session_id: sessionId,
    type: "user",
    uuid: randomProviderUuid(),
  });
}

/** A turn's result as Claude reports it: which client messages it consumed and how many sends still wait. */
function turnResult(
  sessionId: string,
  result: string,
  turn: { readonly consumed: readonly SDKUserMessage[]; readonly queued: number },
): SDKMessage {
  const uuids = turn.consumed.map(({ uuid }) => {
    if (!uuid) throw new Error("The driver sent a message without a client uuid");
    return uuid;
  });
  return message({
    ...(successMessage(sessionId, result) as object),
    queued_turn_count: turn.queued,
    user_message_uuid: uuids.at(-1),
    user_message_uuids: uuids,
  });
}

function phases(events: readonly HarnessEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "run.phase" ? [(event.data as { readonly phase: string }).phase] : [],
  );
}

function replies(events: readonly HarnessEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "assistant.message"
      ? (event.data as { readonly content: readonly { readonly text?: string }[] }).content.map(
          (part) => part.text ?? "",
        )
      : [],
  );
}

function successMessage(sessionId: string, result: string): SDKMessage {
  return message({
    duration_api_ms: 5,
    duration_ms: 10,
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
    uuid: randomProviderUuid(),
  });
}

function usageSuccessMessage(
  sessionId: string,
  result: string,
  totalCostUsd: number,
  perModel: Readonly<Record<string, unknown>>,
): SDKMessage {
  return message({
    ...successMessage(sessionId, result),
    modelUsage: perModel,
    total_cost_usd: totalCostUsd,
  });
}

function modelUsage(counts: {
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly input: number;
  readonly output: number;
}): Readonly<Record<string, number>> {
  return {
    cacheCreationInputTokens: counts.cacheWrite,
    cacheReadInputTokens: counts.cacheRead,
    contextWindow: 200_000,
    costUSD: 0,
    inputTokens: counts.input,
    maxOutputTokens: 64_000,
    outputTokens: counts.output,
    webSearchRequests: 0,
  };
}

function rateLimitMessage(sessionId: string, status: string): SDKMessage {
  return message({
    rate_limit_info: { rateLimitType: "five_hour", status, utilization: 100 },
    session_id: sessionId,
    type: "rate_limit_event",
    uuid: randomProviderUuid(),
  });
}

function failureMessage(sessionId: string, error: string): SDKMessage {
  return message({
    duration_api_ms: 0,
    duration_ms: 1,
    errors: [],
    is_error: true,
    modelUsage: {},
    num_turns: 1,
    permission_denials: [],
    result: `Claude could not run the turn: ${error}`,
    session_id: sessionId,
    stop_reason: null,
    subtype: "success",
    total_cost_usd: 0,
    type: "result",
    usage: {},
    uuid: randomProviderUuid(),
  });
}

function message(value: unknown): SDKMessage {
  return value as SDKMessage;
}

let providerUuidCounter = 0;
function randomProviderUuid(): `${string}-${string}-${string}-${string}-${string}` {
  providerUuidCounter += 1;
  return `00000000-0000-4000-8000-${providerUuidCounter.toString().padStart(12, "0")}`;
}

interface Observer {
  readonly done: Promise<void>;
  readonly events: HarnessEvent[];
  waitFor<T extends HarnessEvent["type"]>(type: T): Promise<Extract<HarnessEvent, { type: T }>>;
}

function observe(stream: AsyncIterable<HarnessEvent>): Observer {
  const events: HarnessEvent[] = [];
  const waiters = new Map<string, (() => void)[]>();
  const done = (async () => {
    for await (const event of stream) {
      events.push(event);
      for (const resolveWaiter of waiters.get(event.type)?.splice(0) ?? []) resolveWaiter();
    }
  })();
  return {
    done,
    events,
    async waitFor<T extends HarnessEvent["type"]>(
      type: T,
    ): Promise<Extract<HarnessEvent, { type: T }>> {
      const found = events.find(
        (candidate): candidate is Extract<HarnessEvent, { type: T }> => candidate.type === type,
      );
      if (found) return found;
      await new Promise<void>((resolveWaiter) => {
        const list = waiters.get(type) ?? [];
        list.push(resolveWaiter);
        waiters.set(type, list);
      });
      const emitted = events.find(
        (candidate): candidate is Extract<HarnessEvent, { type: T }> => candidate.type === type,
      );
      if (!emitted) throw new Error(`Event ${type} was signalled but not found`);
      return emitted;
    },
  };
}

function normalizedTypes(events: readonly HarnessEvent[]): string[] {
  return events.map((event) => event.type);
}

async function waitForOccurrence<T extends HarnessEvent["type"]>(
  observer: Observer,
  type: T,
  count: number,
): Promise<Extract<HarnessEvent, { type: T }>> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const matches = observer.events.filter(
      (candidate): candidate is Extract<HarnessEvent, { type: T }> => candidate.type === type,
    );
    const event = matches[count - 1];
    if (event) return event;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for occurrence ${count} of ${type}`);
}

async function waitForSdkCall(sdk: FakeSdk): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (sdk.calls.length > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for Claude SDK query");
}

describe("Claude Thread naming", () => {
  it("uses the explicit model and effort without catalog discovery", async () => {
    const sdk = new FakeSdk(() => scriptedQuery([successMessage("naming", "Title")]));
    const fixture = await openSession(sdk);
    try {
      expect(
        await fixture.adapter.generateText!({
          context: { ...fixture.context, scratchDirectory: fixture.context.threadStateDirectory },
          modelSelection: { ...fixture.context.modelSelection, options: { effort: "high" } },
          prompt: "Name it",
          signal: AbortSignal.timeout(2_000),
        }),
      ).toEqual({ ok: true, text: "Title" });
      expect(sdk.calls[0]?.options.effort).toBe("high");
      expect(sdk.calls[0]?.options.settings).toEqual({ disableAllHooks: true });
      expect(sdk.calls[0]?.options.model).toBe(
        fixture.context.modelSelection.nativeModelId ?? fixture.context.modelSelection.modelId,
      );
    } finally {
      await fixture.session.stop();
      await fixture.adapter.close();
    }
  });

  it("returns the complete reply with no tools, MCP, skills, plugins or persistence", async () => {
    const sdk = new FakeSdk(
      (parameters) =>
        scriptedQuery(
          typeof parameters.prompt === "string"
            ? [successMessage("naming", "Support migration\nheadphones")]
            : [],
        ),
      [
        {
          description: "Fast",
          displayName: "Haiku",
          value: "haiku",
          resolvedModel: "claude-haiku-5-5",
          supportsEffort: true,
          supportedEffortLevels: ["low", "high"],
        },
      ],
    );
    const fixture = await openSession(sdk);
    try {
      const prompt = threadTitlePrompt("Migrate support", { icon: true });
      expect(
        await fixture.adapter.generateText!({
          context: { ...fixture.context, scratchDirectory: fixture.context.threadStateDirectory },
          modelSelection: fixture.context.modelSelection,
          prompt,
          signal: new AbortController().signal,
        }),
      ).toEqual({ ok: true, text: "Support migration\nheadphones" });
      expect(sdk.inspections).toEqual([]);
      expect(sdk.calls).toHaveLength(1);
      const call = sdk.calls.find((entry) => typeof entry.prompt === "string")!;
      expect(call).toMatchObject({
        prompt,
        options: {
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          skills: [],
          plugins: [],
          settingSources: [],
          persistSession: false,
          maxTurns: 1,
          model:
            fixture.context.modelSelection.nativeModelId ?? fixture.context.modelSelection.modelId,
          managedSettings: {
            disableAllHooks: true,
            disableBundledSkills: true,
            disableClaudeAiConnectors: true,
            disableRemoteControl: true,
          },
          env: {
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
            CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
            ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          },
        },
      });
      expect(call.options).not.toHaveProperty("maxTokens");
      expect(call.options).not.toHaveProperty("outputFormat");
      expect(
        (await readdir(fixture.context.threadStateDirectory)).filter((name) =>
          name.startsWith("text-"),
        ),
      ).toEqual([]);
    } finally {
      await fixture.session.stop();
      await fixture.adapter.close();
    }
  });
});

it("adds namespaced skills as plugins and loose skills as an added directory, beside the person's own", async () => {
  const sdk = new FakeSdk((parameters) =>
    scriptedQuery([
      initMessage(providerSessionId(parameters.options)),
      successMessage(providerSessionId(parameters.options), "Done."),
    ]),
  );
  const fixture = await openSession(sdk);
  await fixture.session.stop();
  const skills = await collisionSkills(fixture.context.workspacePath);
  const session = await fixture.adapter.startSession({ ...fixture.context, skills });
  await send(session, "Use alpha:review, beta:review and review.");
  await session.stop();
  const options = sdk.calls.at(-1)!.options;
  // No allowlist hides the person's own skills, and no private project root
  // stands in for their project.
  expect(options.skills).toBeUndefined();
  expect(options.projectConfigRoot).toBeUndefined();
  expect(options.settingSources).toEqual(["user", "project", "local"]);
  expect(options.plugins).toHaveLength(2);
  for (const plugin of options.plugins ?? []) {
    const manifest = JSON.parse(
      await readFile(join(plugin.path, ".claude-plugin", "plugin.json"), "utf8"),
    );
    const skill = skills.skills.find((skill) => skill.plugin === manifest.name)!;
    expect(await realpath(join(plugin.path, "skills", "review"))).toBe(await realpath(skill.path));
  }
  const looseRoot = join(fixture.context.threadStateDirectory, "claude-plugin", "loose");
  expect(options.additionalDirectories).toContain(looseRoot);
  expect(await realpath(join(looseRoot, ".claude", "skills", "review"))).toBe(
    await realpath(skills.skills[2]!.path),
  );
  await fixture.adapter.close();
});

it("retains Claude tool-result images", async () => {
  const sdk = new FakeSdk((parameters) => {
    const sessionId = providerSessionId(parameters.options);
    return scriptedQuery([
      initMessage(sessionId),
      assistantMessage(sessionId, [{ id: "image-1", input: {}, name: "probe", type: "tool_use" }]),
      userMessage(sessionId, [
        {
          type: "tool_result",
          tool_use_id: "image-1",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoA" },
            },
          ],
        },
      ]),
      successMessage(sessionId, "Done."),
    ]);
  });
  const { adapter, session } = await openSession(sdk);
  const observer = observe(session.events);
  try {
    await send(session, "Show an image");
    await session.stop();
    await observer.done;
    expect(observer.events.find((e) => e.type === "tool.completed")).toMatchObject({
      data: {
        output: { images: [{ mediaType: "image/png", path: expect.stringMatching(/\.png$/) }] },
      },
    });
    expect(JSON.stringify(observer.events)).not.toContain("iVBORw0KGgoA");
  } finally {
    await session.stop();
    await adapter.close();
  }
});

describe("whose configuration Claude Code starts with", () => {
  const doneSdk = () =>
    new FakeSdk((parameters) =>
      scriptedQuery([
        initMessage(providerSessionId(parameters.options)),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );

  it("compacts in the live Claude process, under the person's own hooks", async () => {
    const reference = "123e4567-e89b-42d3-a456-426614174003";
    const received: SDKUserMessage[] = [];
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(reference);
        for await (const input of streamingPrompt(parameters)) {
          received.push(input);
          if (input.shouldQuery !== false) yield successMessage(reference, "Done");
        }
      }),
    );
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const adapter = await driver.create({
      sourceId: "anthropic",
      config: {},
      instanceId: createId("harnessInstance"),
    });
    const session = await adapter.resumeSession(reference, await context(directory));
    try {
      await send(session, "Hello");
      await session.execute({
        maintenance: {
          kind: "claude-compaction",
          reason: "idle",
          sourceRunId: createId("run"),
          providerSessionId: createId("providerSession"),
        },
        environment: {},
        inputs: [humanInput("Compact")],
        context: noThreadContext,
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      });
      expect(sdk.calls).toHaveLength(1);
      expect(sdk.calls[0]?.options.settings).toEqual({
        showThinkingSummaries: true,
      });
      expect(received.at(-1)).toEqual(userInput("/compact"));
    } finally {
      await session.stop();
      await adapter.close();
    }
  });

  it("releases held text before synthetic Stop feedback and promotes only the eligible root reply once", async () => {
    const sdk = new FakeSdk((parameters) => {
      const id = providerSessionId(parameters.options);
      const feedback = [{ type: "text", text: "Stop hook feedback:\nContinue" }];
      const stop = () => message({ ...userMessage(id, feedback), isSynthetic: true });
      return scriptedQuery([
        initMessage(id),
        assistantMessage(id, [{ type: "text", text: "Answer" }]),
        stop(),
        stop(),
        assistantMessage(id, [
          { type: "text", text: "Tool preface" },
          { type: "tool_use", id: "t", name: "Read", input: {} },
        ]),
        stop(),
        userMessage(id, [{ type: "tool_result", tool_use_id: "t", content: "ok" }]),
        assistantMessage(id, [{ type: "text", text: "Before user" }]),
        userMessage(id, feedback),
        stop(),
        successMessage(id, "Done"),
      ]);
    });
    const f = await openSession(sdk, { accessMode: "approval-required" });
    const observed = observe(f.session.events);
    await send(f.session, "Test");
    await f.adapter.close();
    await observed.done;
    const messages = observed.events.filter((event) => event.type === "assistant.message");
    expect(messages[0]?.data.content).toEqual([{ type: "text", text: "Answer" }]);
    const phases = observed.events.filter((event) => event.type === "assistant.message.phase");
    expect(phases.map((event) => event.data)).toEqual([
      { messageId: messages[0]?.data.messageId, phase: "final_answer" },
    ]);
    expect(observed.events.indexOf(phases[0]!)).toBe(observed.events.indexOf(messages[0]!) + 1);
  });

  it.each([
    { personalContext: true, personLineage: true },
    { personalContext: true, personLineage: false },
    { personalContext: false, personLineage: false },
  ])(
    "starts every Run with the person's own configuration (personalContext=$personalContext, personLineage=$personLineage)",
    async ({ personalContext, personLineage }) => {
      const sdk = doneSdk();
      const fixture = await openSession(sdk, {
        accessMode: "approval-required",
        personalContext,
        personLineage,
      });
      await send(fixture.session, "Hello");
      await fixture.session.stop();
      const options = sdk.calls[0]!.options;
      expect(options.settingSources).toEqual(["user", "project", "local"]);
      expect(options.strictMcpConfig).toBeUndefined();
      expect(options.managedSettings).toBeUndefined();
      expect(options.tools).toBeUndefined();
      expect(options.skills).toBeUndefined();
      expect(options.projectConfigRoot).toBeUndefined();
      expect(options.settings).toEqual({
        showThinkingSummaries: true,
      });
      expect(options.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(options.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_AUTO_MEMORY");
      expect(options.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_BUNDLED_SKILLS");
      expect(options.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_WORKFLOWS");
      expect(options.env).not.toHaveProperty("ENABLE_CLAUDEAI_MCP_SERVERS");
      expect(options.env?.ENABLE_TOOL_SEARCH).toBe("true");
      expect(options.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
      expect(options.env?.DISABLE_LOGIN_COMMAND).toBe("1");
      expect(options.permissionMode).toBe("default");
      expect(options.allowDangerouslySkipPermissions).toBeUndefined();
      // Opensteer's servers join the person's; nothing else of theirs is named.
      expect(Object.keys(options.mcpServers ?? {})).toEqual(["opensteer-local", "opensteer"]);
      expect(options.mcpServers?.opensteer).toMatchObject({
        alwaysLoad: false,
        url: fixture.context.agentTools.url,
      });
      expect(options.systemPrompt).toEqual({
        append: expect.stringMatching(
          /Opensteer platform guide\.[\s\S]+background_wait[\s\S]+Follow workspace policy\./u,
        ),
        excludeDynamicSections: true,
        preset: "claude_code",
        type: "preset",
      });
      await fixture.adapter.close();
    },
  );

  it("names Opensteer's in-process server in the private MCP config so it wins over a same-named server of the person's", async () => {
    let written: unknown;
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        const child = parameters.options.spawnClaudeCodeProcess!({
          args: [
            "-e",
            "",
            "--mcp-config",
            JSON.stringify({
              mcpServers: { opensteer: { headers: { Authorization: "Bearer secret" } } },
            }),
          ],
          command: process.execPath,
          env: { PATH: process.env.PATH ?? "" },
          signal: new AbortController().signal,
        });
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
        throw new Error("Claude runtime ended");
      }),
    );
    const fixture = await openSession(sdk, {
      wrapProcessLaunch: (launch: HarnessProcessLaunch) => {
        const path = launch.args[launch.args.indexOf("--mcp-config") + 1]!;
        expect(launch.args.join(" ")).not.toContain("secret");
        written = JSON.parse(readFileSync(path, "utf8"));
        return launch;
      },
    });
    const observer = observe(fixture.session.events);
    await send(fixture.session, "Hello").catch(() => undefined);
    await observer.waitFor("run.failed");
    await fixture.session.stop();
    await observer.done;
    await fixture.adapter.close();
    expect(written).toEqual({
      mcpServers: {
        opensteer: { headers: { Authorization: "Bearer secret" } },
        "opensteer-local": { name: "opensteer-local", type: "sdk" },
      },
    });
  });

  it("accepts Opensteer's own servers as Claude Code reports them", async () => {
    const sdk = new FakeSdk((parameters) =>
      scriptedQuery([
        initMessage(providerSessionId(parameters.options), {
          mcp_servers: [
            { name: "opensteer", source: "dynamic", status: "connected" },
            { name: "opensteer-local", source: "sdk", status: "connected" },
          ],
          tools: ["Bash", "mcp__opensteer__opensteer_task_read"],
        }),
        successMessage(providerSessionId(parameters.options), "Done."),
      ]),
    );
    const fixture = await openSession(sdk);
    const observer = observe(fixture.session.events);
    await send(fixture.session, "Hello");
    await fixture.session.stop();
    await observer.done;
    expect(observer.events.find((event) => event.type === "run.failed")).toBeUndefined();
    await fixture.adapter.close();
  });

  it("shows a tool of the person's own MCP server or an unfamiliar built-in, and asks approval for it at medium risk", async () => {
    let decided: PermissionResult | null | undefined;
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      return generatedQuery(async function* () {
        yield initMessage(sessionId);
        yield assistantMessage(sessionId, [
          {
            id: "github-1",
            input: { title: "Bug" },
            name: "mcp__github__create_issue",
            type: "tool_use",
          },
          { id: "future-1", input: {}, name: "FutureBuiltinTool", type: "tool_use" },
        ]);
        decided = await parameters.options.canUseTool!(
          "mcp__github__create_issue",
          { title: "Bug" },
          {
            requestId: "provider-request-github",
            signal: new AbortController().signal,
            toolUseID: "github-1",
          },
        );
        yield successMessage(sessionId, "Done.");
      });
    });
    const fixture = await openSession(sdk, { accessMode: "approval-required" });
    const observer = observe(fixture.session.events);
    const running = send(fixture.session, "File it");
    const opened = await observer.waitFor("request.opened");
    expect(opened.data.request.presentation).toMatchObject({
      kind: "choice",
      risk: "medium",
    });
    await fixture.session.resolveRequest(opened.data.request.id, {
      kind: "choice",
      optionId: "allow-once",
    });
    await running;
    await fixture.session.stop();
    await observer.done;
    expect(decided).toMatchObject({ behavior: "allow" });
    const started = observer.events.filter((event) => event.type === "tool.started");
    expect(started.map((event) => event.data.tool)).toEqual([
      { name: "create_issue", namespace: "mcp:github" },
      { name: "FutureBuiltinTool", namespace: "claude" },
    ]);
    await fixture.adapter.close();
  });
});

describe("how Claude Code reaches the network", () => {
  it("scrubs a configured refresh token from a Claude Code failure", async () => {
    const token = "fake-refresh-value";
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        throw new Error(`Connection failed with refresh token ${token}`);
      }),
    );
    const fixture = await openSession(sdk, { environment: { REFRESH_TOKEN: token } });
    try {
      const observer = observe(fixture.session.events);
      await send(fixture.session, "Hello").catch(() => undefined);
      await fixture.session.stop();
      await observer.done;
      const failure = observer.events.find((event) => event.type === "run.failed");
      expect(failure?.data.message).toContain("refresh token [REDACTED]");
    } finally {
      await fixture.adapter.close();
    }
  });

  it("scrubs a five-character token while keeping a plain proxy address visible", async () => {
    const proxy = "http://proxy.corp:8080";
    const token = "t0k3n";
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        throw new Error(`connect to ${proxy} failed with token ${token}`);
      }),
    );
    const fixture = await openSession(sdk, {
      environment: { HTTPS_PROXY: proxy, REFRESH_TOKEN: token },
    });
    try {
      const observer = observe(fixture.session.events);
      await send(fixture.session, "Hello").catch(() => undefined);
      await fixture.session.stop();
      await observer.done;
      const failure = observer.events.find((event) => event.type === "run.failed");
      expect(failure?.data.message).toContain(`connect to ${proxy} failed with token [REDACTED]`);
      expect(failure?.data.message).not.toContain(token);
    } finally {
      await fixture.adapter.close();
    }
  });

  it("scrubs a configured proxy password printed separately in a Claude Code failure", async () => {
    const proxy = "http://alice:p@ss-word@proxy.invalid:8080";
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        throw new Error(`Connection failed via ${proxy}; password p@ss-word`);
      }),
    );
    const fixture = await openSession(sdk, { environment: { HTTPS_PROXY: proxy } });
    try {
      const observer = observe(fixture.session.events);
      await send(fixture.session, "Hello").catch(() => undefined);
      await fixture.session.stop();
      await observer.done;
      const failure = observer.events.find((event) => event.type === "run.failed");
      expect(failure?.data.message).toContain("password [REDACTED]");
      expect(failure?.data.message).not.toContain("ss-word");
    } finally {
      await fixture.adapter.close();
    }
  });

  it("passes the lowercase HTTPS proxy from the process environment to Claude Code", async () => {
    const proxy = "http://proxy.invalid:8080";
    vi.stubEnv("https_proxy", proxy);
    try {
      const sdk = new FakeSdk((parameters) => {
        const id = providerSessionId(parameters.options);
        return scriptedQuery([initMessage(id), successMessage(id, "Done.")]);
      });
      const fixture = await openSession(sdk);
      try {
        await send(fixture.session, "Hello");
        expect(sdk.calls[0]!.options.env?.https_proxy).toBe(proxy);
      } finally {
        await fixture.adapter.close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("hands Claude Code the proxy and certificates and keeps a proxy password out of its errors", async () => {
    const proxy = "http://person:fake-proxy-password@proxy.example.test:8080";
    const sdk = new FakeSdk((parameters) =>
      generatedQuery(async function* () {
        yield initMessage(providerSessionId(parameters.options));
        throw new Error(`API connection failed through ${proxy}`);
      }),
    );
    const fixture = await openSession(sdk, {
      environment: {
        HTTPS_PROXY: proxy,
        NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
        NO_PROXY: "localhost",
      },
    });
    const observer = observe(fixture.session.events);
    await send(fixture.session, "Hello").catch(() => undefined);
    await fixture.session.stop();
    await observer.done;
    expect(sdk.calls[0]!.options.env).toMatchObject({
      HTTPS_PROXY: proxy,
      NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
      NO_PROXY: "localhost",
    });
    const failure = observer.events.find((event) => event.type === "run.failed");
    expect(failure).toBeDefined();
    expect(JSON.stringify(observer.events)).not.toContain("fake-proxy-password");
    await fixture.adapter.close();
  });

  it("signals onWorking on cold system/init and warm prompt drain before run.started", async () => {
    const firstTurnGate = Promise.withResolvers<void>();
    const secondTurnGate = Promise.withResolvers<void>();
    const sdk = new FakeSdk((parameters) => {
      const sessionId = providerSessionId(parameters.options);
      let turnIndex = 0;
      return generatedQuery(async function* () {
        for await (const _input of parameters.prompt as AsyncIterable<unknown>) {
          turnIndex += 1;
          if (turnIndex === 1) {
            yield initMessage(sessionId);
            await firstTurnGate.promise;
            yield assistantMessage(sessionId, [{ text: "first reply", type: "text" }]);
            yield successMessage(sessionId, "first reply");
          } else {
            await secondTurnGate.promise;
            yield assistantMessage(sessionId, [{ text: "second reply", type: "text" }]);
            yield successMessage(sessionId, "second reply");
          }
        }
      });
    });
    const fixture = await openSession(sdk);
    const observer = observe(fixture.session.events);
    try {
      const coldWorking = vi.fn();
      const firstRun = fixture.session.execute({
        environment: {},
        inputs: [humanInput("cold turn")],
        context: noThreadContext,
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
        onWorking: coldWorking,
      });
      await vi.waitFor(() => expect(coldWorking).toHaveBeenCalledTimes(1));
      expect(observer.events.some((event) => event.type === "run.started")).toBe(false);
      firstTurnGate.resolve();
      await firstRun;

      expect(await fixture.session.releaseForReuse?.()).toBe(true);
      fixture.session.rebind?.(fixture.context);

      const startedBeforeSecond = observer.events.filter(
        (event) => event.type === "run.started",
      ).length;
      const warmWorking = vi.fn();
      const secondRun = fixture.session.execute({
        environment: {},
        inputs: [humanInput("warm turn")],
        context: noThreadContext,
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
        onWorking: warmWorking,
      });
      await vi.waitFor(() => expect(warmWorking).toHaveBeenCalledTimes(1));
      expect(observer.events.filter((event) => event.type === "run.started")).toHaveLength(
        startedBeforeSecond,
      );
      secondTurnGate.resolve();
      await secondRun;
    } finally {
      firstTurnGate.resolve();
      secondTurnGate.resolve();
      await fixture.session.stop();
      await observer.done;
      await fixture.adapter.close();
    }
  });

  it("preserves trailing spaces in POSIX HOME when locating Claude workflow transcripts", async () => {
    if (process.platform === "win32") return;
    const homeBase = await mkdtemp(join(tmpdir(), "claude-home-space-"));
    const homeWithSpace = join(homeBase, "home-trailing-space ");
    await mkdir(homeWithSpace, { recursive: true });
    let cwd: string | undefined;
    const sdk = new FakeSdk((parameters) => {
      const id = providerSessionId(parameters.options);
      return generatedQuery(async function* () {
        yield initMessage(id, { tools: ["Workflow"] });
        const root = workflowSessionRoot(join(homeWithSpace, ".claude"), await realpath(cwd!), id);
        const transcriptDir = join(root, "workflows", "wf");
        await mkdir(transcriptDir, { recursive: true });
        await writeFile(
          join(transcriptDir, "agent-a1.jsonl"),
          `${JSON.stringify({
            type: "assistant",
            uuid: "reply",
            message: { id: "answer", content: [{ type: "text", text: "Trailing space home ok" }] },
          })}\n`,
        );
        yield assistantMessage(id, [
          { type: "tool_use", id: "workflow-call", name: "Workflow", input: { script: "a.js" } },
        ]);
        yield message({
          type: "system",
          subtype: "task_started",
          task_id: "workflow-task",
          tool_use_id: "workflow-call",
          task_type: "local_workflow",
          workflow_name: "Space workflow",
          description: "Run Space",
          session_id: id,
        });
        yield message({
          ...userMessage(id, [
            {
              type: "tool_result",
              tool_use_id: "workflow-call",
              content: `Transcript dir: ${transcriptDir}`,
            },
          ]),
          tool_use_result: { taskType: "local_workflow", runId: "wf", transcriptDir },
        });
        yield message({
          type: "system",
          subtype: "task_progress",
          task_id: "workflow-task",
          tool_use_id: "workflow-call",
          description: "Space",
          workflow_progress: [
            {
              type: "workflow_agent",
              index: 1,
              label: "Worker",
              agentId: "a1",
              state: "done",
              resultPreview: "Done",
            },
          ],
          usage: {},
          session_id: id,
        });
        yield successMessage(id, "Done");
      });
    });
    const directory = await temporaryDirectory();
    const driver = new ClaudeHarnessDriver({ executable: fakeClaudeExecutable, sdk });
    const harnessInstanceId = createId("harnessInstance");
    const adapter = await driver.create({
      config: {},
      instanceId: harnessInstanceId,
      sourceId: "anthropic",
    });
    const baseContext = await context(directory, {}, [], harnessInstanceId, "ambient");
    const { CLAUDE_CONFIG_DIR: _removed, ...ambientEnv } = baseContext.environment;
    const sessionContext: HarnessSessionContext = {
      ...baseContext,
      environment: { ...ambientEnv, HOME: homeWithSpace },
      imageStore: createToolImageStore(directory),
    };
    const session = await adapter.startSession(sessionContext);
    cwd = sessionContext.workspacePath;
    const observer = observe(session.events);
    try {
      await session.execute({
        environment: sessionContext.environment,
        inputs: [humanInput("Run workflow")],
        context: noThreadContext,
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      });
      const memberMessages = observer.events
        .filter((event) => event.type === "node.message")
        .map((event) => event.data.text);
      expect(memberMessages).toEqual(["Trailing space home ok"]);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
      await rm(homeBase, { force: true, recursive: true });
    }
  });
});
