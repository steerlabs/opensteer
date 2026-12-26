import { PccClient } from "../workers/pcc-client.js";
import { WorkerPlacement } from "../workers/worker-placement.js";
import { pluginSnapshotDigest } from "@opensteer/agent-plugins";
import * as pluginCache from "../skills/plugin-cache.js";
import { fetchPluginPackage, prunePluginCache } from "../skills/plugin-cache.js";
import { createHostTransport, HostTransportError } from "@opensteer/runner-client";
import { existsSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { BrowserCdpRelay } from "../browser/browser-cdp-relay.js";
import { harnessLaunchValidationHook } from "../shell/machine-access-setup.js";
import { AttachmentCache } from "../attachments/attachment-cache.js";
import { RunFileError, RunFiles } from "../attachments/run-files.js";
import { agentTools } from "@opensteer/agent-tools";
import { networkCredentialSecrets } from "@opensteer/shared/safeMessage";
import {
  ignoreForeignTestRequest,
  probeTestServer,
} from "@opensteer/shared/test-support/serverProbes";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  HarnessIdSchema,
  MessageContentSchema,
  ModelSelectionSchema,
  OpensteerError,
  ThreadAccessModeSchema,
  createId,
  harnessCatalog,
  harnessKindRecord,
  harnessRuntimeVersion,
  harnessSessionBrokenFailureCode,
  requestChoiceTextMaxLength,
  requestLabelMaxLength,
  requestTextMaxLength,
  requestTitleMaxLength,
  runFailureMessageMaxLength,
  runOutOfMemoryCode,
  runTerminationUnprovenCode,
  toolArgumentsMaxSerializedBytes,
  toolOutputTextMaxBytes,
  utf8ByteLength,
  type HarnessInstanceId,
  type MessageAuthor,
  type PendingRequest,
  type RequestId,
  type ComputerFolder,
  type RequestResponse,
} from "@opensteer/core";
import {
  BoundedEventStream,
  backgroundTextResult,
  runTitleProcess,
  HarnessSteerDeliveryUnknownError,
  HarnessRegistry,
  EngineInstallationResolver,
  SubagentNodes,
  type HarnessAdapter,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type WorkerEngine,
  type HarnessEvent,
  type HarnessInput,
  type HarnessSession,
  type HarnessProviderStoreScope,
  type HarnessSessionContext,
  type HarnessSourceDescriptor,
  type HarnessSteerInput,
  type HarnessRunInput,
  trackSignInRenewal,
} from "@opensteer/harness";
import {
  CorrelationIdSchema,
  HostBackgroundTextSchema,
  pendingAgentEventMaxSerializedBytes,
  PendingAgentEventSchema,
  RunnerCommandSchema,
  RunnerConnectionFenceSchema,
  RunnerAgentsModuleSchema,
  type HarnessInstanceCatalog,
  type RunnerCommand,
  type RunnerOperationalReport,
  type RunWorkspace,
} from "@opensteer/protocol";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { z } from "zod";
import WebSocket from "ws";
import { delay } from "@opensteer/shared/delay";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { thoughtHoldMs } from "./held-for-readers.js";
import { getCurrentTest } from "vitest/suite";
import {
  AgentHomeManager,
  awayInstructionsSource,
  formatAgentInstructions,
} from "../folders/agent-home.js";
import {
  harnessProfileDirectory,
  prepareHarnessProviderState,
} from "../harness/harness-provider-state.js";
import { createHarnessRegistry } from "../harness/harness-registry.js";
import {
  AgentsWorkSession,
  CausallyOrderedRunnerSink,
  WebSocketMessageSink,
} from "../host/host-connection.js";
import { CredentialProxy } from "../credentials/credential-proxy.js";
import { RunJournal, RunJournalError } from "./run-journal.js";
import {
  ExecutionContainment,
  executionScopeVariable,
  startFirstToGoUnderMemoryPressure,
} from "./execution-containment.js";
import {
  maxRunningRuns,
  RunnerRuntime,
  harnessProcessEnvironment,
  type RunnerRuntimeOptions,
  type RunnerMessageSink,
} from "./runtime.js";
import { warmEngineKey, WarmEnginePool } from "./warm-engine-pool.js";
import {
  providerContinuationIdentityProjector,
  RunnerConnectionFenceLedger,
} from "@opensteer/runner-client";

const testNativeFsHelperBinary = fileURLToPath(
  new URL(
    `../../native-fs-helper/opensteer-native-fs${process.platform === "win32" ? ".exe" : ""}`,
    import.meta.url,
  ),
);
const testAgentSkills = {
  paths: {
    "opensteer:skills": "/runner/agent-skills/skills/skills",
    "opensteer:memory": "/runner/agent-skills/skills/memory",
    "opensteer:home-setup": "/runner/agent-skills/skills/home-setup",
    "opensteer:manager": "/runner/agent-skills/skills/manager",
    "opensteer:plugins": "/runner/agent-skills/skills/plugins",
    "opensteer:browser": "/runner/agent-skills/skills/browser",
    "opensteer:code": "/runner/agent-skills/skills/code",
    "opensteer:computer-use": "/runner/agent-skills/skills/computer-use",
    "opensteer:computers": "/runner/agent-skills/skills/computers",
    "opensteer:devices": "/runner/agent-skills/skills/devices",
    "opensteer:interface": "/runner/agent-skills/skills/interface",
    "opensteer:automations": "/runner/agent-skills/skills/automations",
  },
  rootPath: "/runner/agent-skills",
} as const;
const testDeploymentShape = {
  kind: "personal" as const,
} as const;
const testPersonalDeploymentShape = {
  kind: "personal" as const,
} as const;
const testServerDeploymentShape = {
  kind: "personal" as const,
} as const;
const projectContinuationIdentity = providerContinuationIdentityProjector(
  generateKeyPairSync("ed25519").privateKey,
);
const testApprovalRequestId = createId("request");
const testInputRequestId = createId("request");
const testBrowserHarnessExecutable = "/opt/opensteer/browser-harness";
const testPrivateStateRoot = mkdtempSync(join(tmpdir(), "opensteer-runner-runtime-test-"));

afterAll(async () => {
  await rm(testPrivateStateRoot, { force: true, recursive: true });
});

describe("RunnerRuntime", () => {
  it.each([false, true])(
    "ignores a legacy pending header before and after background, preserving a person's Stop (%s)",
    async (personStops) => {
      const host = createServer((request, response) => {
        if (ignoreForeignTestRequest(request, response, (path) => path === "/internal/v1/mcp"))
          return;
        let body = "";
        request.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on("end", () => {
          response.writeHead(200, {
            "content-type": "application/json",
            ...(body.includes("access_request") ? { "x-opensteer-request-pending": "1" } : {}),
          });
          response.end('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}');
        });
      });
      host.listen(0, "127.0.0.1");
      await once(host, "listening");
      const address = host.address();
      if (!address || typeof address === "string") throw new Error("No fake Host address");
      const session = new HeldHarnessSession();
      const interrupt = vi.spyOn(session, "interrupt");
      const steer = vi.fn(async () => undefined);
      Object.assign(session, { steer });
      const driver = new FakeHarnessDriver("test-driver", () => session);
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = configuredRuntime({
        environmentId,
        registry,
        hostTransport: createHostTransport({
          mode: "development",
          hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        }),
      });
      const command = executeCommand(environmentId);
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
      try {
        await probeTestServer(host);
        await reconcile(registry, command);
        await runtime.handleCommand(command, sink);
        await waitUntil(() => hasEvent(messages, "run.started"));
        const context = driver.context!;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await (
          await fetch(context.agentTools.url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${context.agentTools.token}`,
              "content-type": "application/json",
            },
            body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"access_request"}}',
          })
        ).arrayBuffer();
        const initialSteer = await runtime.handleCommand(
          steerCommand(environmentId, {
            runId: command.context.runId,
            threadId: command.context.threadId,
            messageId: createId("message"),
          }),
          sink,
        );
        expect(initialSteer.status).toBe("accepted");
        expect(steer).toHaveBeenCalledTimes(1);
        session.publish({ type: "run.phase", data: { phase: "background" } });
        await vi.waitFor(() => expect(hasEvent(messages, "run.phase")).toBe(true));
        // The Host can deliver a continuation as soon as it sees background.
        const admitted = await runtime.handleCommand(
          steerCommand(environmentId, {
            runId: command.context.runId,
            threadId: command.context.threadId,
            messageId: createId("message"),
          }),
          sink,
        );
        expect(admitted.status).toBe("accepted");
        expect(steer).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(59_999);
        expect(interrupt).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(interrupt).not.toHaveBeenCalled();
        expect(runtime.activeRunIds()).toContain(command.context.runId);
        if (personStops)
          await runtime.handleCommand(
            {
              type: "run.interrupt",
              commandId: createId("command"),
              correlationId: command.correlationId,
              environmentId,
              runId: command.context.runId,
              threadId: command.context.threadId,
            },
            sink,
          );
        else session.publish({ type: "run.completed", data: { status: "completed" } });
        vi.useRealTimers();
        await waitUntil(() => runtime.activeRunIds().length === 0);
        expect(hasEvent(messages, personStops ? "run.interrupted" : "run.completed")).toBe(true);
        expect(hasEvent(messages, personStops ? "run.completed" : "run.interrupted")).toBe(false);
      } finally {
        vi.useRealTimers();
        await runtime.close();
        host.closeAllConnections();
        await new Promise<void>((resolve) => host.close(() => resolve()));
      }
    },
  );

  it("lets a sign-in renewal under way finish before it ends the engines", async () => {
    const registry = new HarnessRegistry();
    const closing = vi.spyOn(registry, "close");
    const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
    const renewal = Promise.withResolvers<void>();
    expect(runtime.idleForUpdate()).toBe(true);
    void trackSignInRenewal(renewal.promise);
    const warm = vi.spyOn(WarmEnginePool.prototype, "close");
    // No update, and no computer going to sleep, begins a stop in the middle of one.
    expect(runtime.idleForUpdate()).toBe(false);
    const closed = runtime.close();
    // Everything that comes before it in the shutdown is done.
    await vi.waitFor(() => expect(warm).toHaveBeenCalled());
    await warm.mock.results[0]!.value;
    await new Promise((resolve) => setImmediate(resolve));
    expect(closing).not.toHaveBeenCalled();
    renewal.resolve();
    await closed;
    expect(closing).toHaveBeenCalledOnce();
  });

  it("gives a renewal its time from when the Runner was asked to stop, and no more", async () => {
    vi.useFakeTimers();
    const renewal = Promise.withResolvers<void>();
    try {
      const registry = new HarnessRegistry();
      const closing = vi.spyOn(registry, "close");
      const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
      void trackSignInRenewal(renewal.promise);
      // What tells the Home about the stop comes first, and takes a while.
      await runtime.drainTerminalJournals();
      await vi.advanceTimersByTimeAsync(40_000);
      const closed = runtime.close();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(closing).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(closing).toHaveBeenCalledOnce());
      await closed;
    } finally {
      renewal.resolve();
      vi.useRealTimers();
    }
  });

  it("retries a fenced Run stop until it can confirm containment", async () => {
    const registry = new HarnessRegistry();
    registry.registerDriver(new FakeHarnessDriver());
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const containment = new ExecutionContainment({
      bootId: "unverified-run-stop",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    const terminate = vi.spyOn(containment, "terminate").mockResolvedValue("unverifiable");
    const runtime = configuredRuntime({ environmentId, registry, containment });
    const unverified = Promise.withResolvers<void>();
    const confirmed = Promise.withResolvers<void>();
    const sink: RunnerMessageSink = {
      async send(report) {
        if (report.type !== "runner.event") return;
        if (
          report.event.type === "run.failed" &&
          report.event.data.code === runTerminationUnprovenCode
        )
          unverified.resolve();
        if (report.event.type === "run.interrupted") confirmed.resolve();
      },
    };
    try {
      await reconcile(registry, command);
      await runtime.attach(
        { ...testConnectionFence, type: "host.executions.attached", leaseMs: 60_000, results: [] },
        sink,
      );
      await expect(runtime.handleCommand(command, sink)).resolves.toMatchObject({
        status: "accepted",
      });
      await unverified.promise;
      const commandId = createId("command");
      const stop = {
        type: "run.interrupt" as const,
        commandId,
        correlationId: CorrelationIdSchema.parse(commandId),
        runId: command.context.runId,
        threadId: command.context.threadId,
        environmentId,
        bindingGeneration: command.context.bindingGeneration,
      };
      await expect(runtime.handleCommand(stop, sink)).resolves.toMatchObject({
        status: "rejected",
        error: { retryable: true, message: "Run containment could not be verified" },
      });
      const request = { ...stop, stop: { id: commandId, bootId: "boot-control-test" } };
      const calls = terminate.mock.calls.length;
      await expect(
        runtime.handleCommand({ ...request, stop: { id: commandId, bootId: "old-boot" } }, sink),
      ).resolves.toEqual({ status: "accepted", stopState: "never-seen" });
      expect(terminate).toHaveBeenCalledTimes(calls);
      await expect(runtime.handleCommand(request, sink)).resolves.toEqual({
        status: "accepted",
        stopState: "still-ending",
      });
      terminate.mockResolvedValue("proven");
      await expect(runtime.handleCommand(request, sink)).resolves.toEqual({
        status: "accepted",
        stopState: "ended",
      });
      await confirmed.promise;
      const endedCalls = terminate.mock.calls.length;
      await expect(runtime.handleCommand(request, sink)).resolves.toEqual({
        status: "accepted",
        stopState: "ended",
      });
      expect(terminate).toHaveBeenCalledTimes(endedCalls);
    } finally {
      await runtime.close();
    }
  });

  it("W2: holds the thread before emitting an unproven terminal event, including when containment is unverifiable", async () => {
    const registry = new HarnessRegistry();
    registry.registerDriver(new FakeHarnessDriver());
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const containment = new ExecutionContainment({
      bootId: "w2-unverifiable-hold",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    vi.spyOn(containment, "terminate").mockResolvedValue("unverifiable");
    const runtime = configuredRuntime({ environmentId, registry, containment });
    const followUpResult =
      Promise.withResolvers<Awaited<ReturnType<typeof runtime.handleCommand>>>();
    const sink: RunnerMessageSink = {
      async send(report) {
        if (
          report.type === "runner.event" &&
          report.event.type === "run.failed" &&
          report.event.data.code === runTerminationUnprovenCode
        ) {
          // Immediately dispatch a follow-up Run on the same thread FROM INSIDE the
          // terminal event emit, before the #execute finally block finishes.
          const base = executeCommand(environmentId);
          const followUp = {
            ...base,
            context: {
              ...base.context,
              bindingGeneration: command.context.bindingGeneration + 1,
              threadId: command.context.threadId,
            },
          };
          followUpResult.resolve(await runtime.handleCommand(followUp, sink));
        }
      },
    };
    try {
      await reconcile(registry, command);
      await runtime.attach(
        { ...testConnectionFence, type: "host.executions.attached", leaseMs: 60_000, results: [] },
        sink,
      );
      await expect(runtime.handleCommand(command, sink)).resolves.toMatchObject({
        status: "accepted",
      });
      await expect(followUpResult.promise).resolves.toMatchObject({
        status: "rejected",
        error: {
          code: "conflict",
          reason: "previous-stop-unconfirmed",
          retryable: true,
        },
      });
    } finally {
      await runtime.close();
    }
  });

  /** A Run of an engine that would be kept warm, whose processes are listed only while `answers`. */
  async function listedRun(answers: () => boolean) {
    const registry = new HarnessRegistry();
    const driver = new FakeHarnessDriver("listed-run", () =>
      Object.assign(new FakeHarnessSession(), { releaseForReuse: async () => true }),
    );
    driver.capabilities = { ...driver.capabilities, warmReuse: true };
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const command = executeCommand(environmentId, driver.kind);
    const containment = new ExecutionContainment({
      bootId: "listed-run",
      dataDirectory: testPrivateStateRoot,
      listAnswerMs: 20,
      listProcesses: () => (answers() ? Promise.resolve([]) : new Promise(() => undefined)),
      terminationGraceMs: 20,
    });
    const runtime = configuredRuntime({
      containment,
      environmentId,
      registry,
      stopTimings: { graceMs: 20, uncontainedRetryMs: 30 },
    });
    onTestFinished(async () => void (await runtime.close()));
    const ends: string[] = [];
    const sink: RunnerMessageSink = {
      async send(report) {
        if (
          report.type === "runner.event" &&
          ["run.completed", "run.failed", "run.interrupted"].includes(report.event.type)
        )
          ends.push(report.event.type);
      },
    };
    await reconcile(registry, command);
    await runtime.attach(
      { ...testConnectionFence, type: "host.executions.attached", leaseMs: 60_000, results: [] },
      sink,
    );
    await expect(runtime.handleCommand(command, sink)).resolves.toMatchObject({
      status: "accepted",
    });
    const next = () =>
      runtime.handleCommand(
        RunnerCommandSchema.parse({
          ...command,
          commandId: createId("command"),
          context: { ...command.context, runId: createId("run") },
        }),
        sink,
      );
    return { ends, next };
  }

  it("ends a Run as it ended when one look at its processes gets no answer", async () => {
    let looks = 0;
    const { ends, next } = await listedRun(() => (looks += 1) > 1);
    await vi.waitFor(() => expect(ends).toEqual(["run.completed"]), { timeout: 5_000 });
    await vi.waitFor(async () => expect(await next()).toMatchObject({ status: "accepted" }));
  });

  it("holds the next Run while no look gets an answer, and confirms the end when one does", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    onTestFinished(() => void vi.useRealTimers());
    let answers = false;
    const { ends, next } = await listedRun(() => answers);
    const passUntilEnds = async (count: number) => {
      while (ends.length < count) await vi.advanceTimersByTimeAsync(100);
    };
    await passUntilEnds(1);
    expect(ends).toEqual(["run.failed"]);
    expect(await next()).toMatchObject({
      error: { reason: "previous-stop-unconfirmed", retryable: true },
      status: "rejected",
    });
    answers = true;
    await passUntilEnds(2);
    expect(ends).toEqual(["run.failed", "run.interrupted"]);
    expect(await next()).toMatchObject({ status: "accepted" });
  });

  it.each(["timeout", "shutdown"] as const)("reaps background processes on %s", async (mode) => {
    const registry = new HarnessRegistry();
    const driver = new FakeHarnessDriver();
    const create = driver.create.bind(driver);
    const pidFile = join(testPrivateStateRoot, `background-${randomUUID()}.pid`);
    vi.spyOn(driver, "create").mockImplementation(async (input) => ({
      ...(await create(input)),
      generateText: async ({ context, signal }) =>
        backgroundTextResult(signal, () =>
          runTitleProcess(
            context,
            {
              executable: process.execPath,
              args: [
                "-e",
                "require('node:fs').writeFileSync(process.argv[1], String(process.pid));setInterval(()=>{},1000)",
                pidFile,
              ],
              cwd: context.scratchDirectory,
              environment: context.environment,
            },
            signal,
          ),
        ),
    }));
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const runtime = configuredRuntime({ environmentId, registry });
    await reconcile(registry, command);
    const request = HostBackgroundTextSchema.parse({
      ...testConnectionFence,
      type: "host.background-text",
      attemptId: randomUUID(),
      environmentId,
      harnessInstanceId: command.context.harnessInstanceId,
      harnessRevision: command.context.harness.runtimeRevision,
      modelSelection: command.context.modelSelection,
      prompt: "hello",
      deadline: new Date(Date.now() + (mode === "timeout" ? 1000 : 30_000)).toISOString(),
    });
    try {
      const generation = runtime.generateBackgroundText(request);
      let pid = 0;
      await vi.waitFor(
        async () => {
          pid = Number(await readFile(pidFile, "utf8"));
          expect(pid).toBeGreaterThan(0);
        },
        { timeout: 2_000 },
      );
      if (mode === "shutdown") {
        const second = runtime.generateBackgroundText({ ...request, attemptId: randomUUID() });
        // A third attempt waits for a slot rather than failing its candidate.
        const third = runtime.generateBackgroundText({ ...request, attemptId: randomUUID() });
        await runtime.close();
        await expect(second).resolves.toEqual({ ok: false, failure: "timeout" });
        await expect(third).resolves.toEqual({ ok: false, failure: "unavailable" });
      }
      await expect(generation).resolves.toEqual({ ok: false, failure: "timeout" });
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await runtime.close();
      await rm(pidFile, { force: true });
    }
  });

  it("runs two background attempts at once and starts a third when a slot frees", async () => {
    const registry = new HarnessRegistry();
    const driver = new FakeHarnessDriver();
    const create = driver.create.bind(driver);
    const releases: (() => void)[] = [];
    vi.spyOn(driver, "create").mockImplementation(async (input) => ({
      ...(await create(input)),
      generateText: async ({ prompt }) => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return { ok: true, text: prompt };
      },
    }));
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const runtime = configuredRuntime({ environmentId, registry });
    await reconcile(registry, command);
    const attempt = (prompt: string) =>
      runtime.generateBackgroundText(
        HostBackgroundTextSchema.parse({
          ...testConnectionFence,
          type: "host.background-text",
          attemptId: randomUUID(),
          environmentId,
          harnessInstanceId: command.context.harnessInstanceId,
          harnessRevision: command.context.harness.runtimeRevision,
          modelSelection: command.context.modelSelection,
          prompt,
          deadline: new Date(Date.now() + 30_000).toISOString(),
        }),
      );
    try {
      const attempts = [attempt("first"), attempt("second"), attempt("third")];
      await vi.waitFor(() => expect(releases).toHaveLength(2), { timeout: 2_000 });
      releases[0]!();
      await vi.waitFor(() => expect(releases).toHaveLength(3), { timeout: 2_000 });
      releases[1]!();
      releases[2]!();
      await expect(Promise.all(attempts)).resolves.toEqual(
        ["first", "second", "third"].map((text) => ({ ok: true, text })),
      );
    } finally {
      for (const release of releases) release();
      await runtime.close();
    }
  });

  it("tears down a Run while independent background text is pending", async () => {
    const registry = new HarnessRegistry();
    const driver = new FakeHarnessDriver("test-driver", () => new ScriptedHarnessSession([]));
    const create = driver.create.bind(driver);
    let started = false;
    let finished = false;
    vi.spyOn(driver, "create").mockImplementation(async (input) => ({
      ...(await create(input)),
      generateText: async ({ signal }) => {
        started = true;
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        finished = true;
        return { ok: false, failure: "timeout" };
      },
    }));
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const runtime = configuredRuntime({ environmentId, registry });
    await reconcile(registry, command);
    const generation = runtime.generateBackgroundText(
      HostBackgroundTextSchema.parse({
        ...testConnectionFence,
        type: "host.background-text",
        attemptId: randomUUID(),
        environmentId,
        harnessInstanceId: command.context.harnessInstanceId,
        harnessRevision: command.context.harness.runtimeRevision,
        modelSelection: command.context.modelSelection,
        prompt: "hello",
        deadline: new Date(Date.now() + 30_000).toISOString(),
      }),
    );
    try {
      await vi.waitFor(() => expect(started).toBe(true), { timeout: 2_000 });
      await runtime.handleCommand(command, { send: async () => undefined });
      await vi.waitFor(() => expect(runtime.activeRunIds()).toEqual([]), { timeout: 2_000 });
      expect(finished).toBe(false);
    } finally {
      await runtime.close();
      await generation;
    }
  });

  it.each(["missing", "expired", "heartbeat", "attach", "interrupted"] as const)(
    "waits for its first correlated lease before preparing or executing a Run (%s)",
    async (grant) => {
      const driver = new FakeHarnessDriver();
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const prepare = vi.fn(async () => ({
        agentHomePath: "/runner/workspace",
        instructions: undefined,
        path: "/runner/workspace",
      }));
      const runtime = configuredRuntime({
        environmentId,
        manualLeaseGrants: true,
        registry,
        workspacePrepare: prepare,
      });
      const execute = executeCommand(environmentId);
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
      await reconcile(registry, execute);
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      try {
        await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({ status: "accepted" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(prepare).not.toHaveBeenCalled();
        expect(driver.contexts).toHaveLength(0);
        expect(runtime.activeRunIds()).toEqual([execute.context.runId]);
        if (grant === "heartbeat") {
          grantRuntimeLease(runtime, execute);
        } else if (grant === "attach") {
          runtime.attachInventory();
          await runtime.attach(
            {
              ...testConnectionFence,
              leaseMs: execute.context.executionLeaseMs,
              results: [{ nextOrdinal: 0, runId: execute.context.runId, status: "attached" }],
              type: "host.executions.attached",
            },
            sink,
          );
        } else if (grant === "expired") {
          // A delayed grant whose correlated deadline passed must never open
          // a workspace in the interval before the next watchdog tick.
          grantRuntimeLease(
            runtime,
            execute,
            new Date(Date.now() - execute.context.executionLeaseMs).toISOString(),
          );
        } else if (grant === "interrupted") {
          await runtime.handleCommand(
            {
              commandId: createId("command"),
              correlationId: execute.correlationId,
              environmentId,
              runId: execute.context.runId,
              threadId: execute.context.threadId,
              type: "run.interrupt",
            },
            sink,
          );
          grantRuntimeLease(runtime, execute);
        } else {
          await vi.advanceTimersByTimeAsync(execute.context.executionLeaseMs);
        }
        await waitUntil(() => runtime.activeRunIds().length === 0);
        const started = grant === "heartbeat" || grant === "attach";
        expect(prepare).toHaveBeenCalledTimes(started ? 1 : 0);
        expect(driver.contexts).toHaveLength(started ? 1 : 0);
        const events = messages.flatMap((message) =>
          message.type === "runner.event" ? [message.event.type] : [],
        );
        if (started) {
          expect(events).toContain("run.started");
          expect(events.at(-1)).toBe("run.completed");
        } else {
          expect(events).toEqual(["run.interrupted"]);
        }
      } finally {
        await runtime.close();
        vi.useRealTimers();
      }
    },
  );

  it("pairs a voice relay with normal Run preparation and ends it on interrupt", async () => {
    const driver = new FakeHarnessDriver("test-driver", () => new HeldHarnessSession());
    Object.defineProperty(driver, "capabilities", {
      value: { ...fakeHarnessCapabilities, voiceCalls: true },
    });
    const create = driver.create.bind(driver);
    vi.spyOn(driver, "create").mockImplementation(async (input) => ({
      ...(await create(input)),
      capabilities: driver.capabilities,
    }));
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const base = executeCommand(environmentId);
    const sessionId = randomUUID();
    const execute = {
      ...base,
      context: { ...base.context, voiceCall: { sessionId, admittedAt: new Date().toISOString() } },
    };
    const command = {
      action: "start" as const,
      sessionId,
      runId: execute.context.runId,
      offer: "private-offer",
    };
    try {
      await reconcile(registry, execute);
      const drivers = RunnerAgentsModuleSchema.shape.harnessDrivers.parse(
        await runtime.harnessDrivers(),
      );
      expect(drivers).toContainEqual(
        expect.objectContaining({ driverKind: "test-driver", voiceCalls: true }),
      );
      const relay = runtime.voice(execute.context.requestedBy, command);
      await runtime.handleCommand(execute, { send: async () => undefined });
      await vi.waitFor(() => expect(driver.context?.voiceCall).toBeDefined(), { timeout: 2000 });
      const call = driver.context!.voiceCall!;
      expect(await call.offer).toBe("private-offer");
      expect(driver.context?.agentTools.token).not.toBe(execute.context.runToken);
      expect(driver.context?.threadStateDirectory).toContain(`call-${execute.context.runId}`);
      call.answer("private-answer");
      expect(await relay).toEqual({ ok: true, answer: "private-answer" });
      await runtime.handleCommand(
        {
          type: "run.interrupt",
          commandId: createId("command"),
          correlationId: execute.correlationId,
          environmentId,
          runId: execute.context.runId,
          threadId: execute.context.threadId,
        },
        { send: async () => undefined },
      );
      expect(call.signal.aborted).toBe(true);
      expect(await runtime.voice(execute.context.requestedBy, command)).toMatchObject({
        ok: false,
        reason: "voice-ended",
      });
      expect(driver.resumedReferences).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("starts the harness as the driver built it, carrying this Run's scope", async () => {
    const driver = new FakeHarnessDriver();
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId);
    try {
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, { send: async () => undefined });
      await waitUntil(() => driver.contexts.length === 1);
      const context = driver.context;
      expect(context?.threadStateDirectory).toBe(
        join(testPrivateStateRoot, "threads", execute.context.threadId),
      );
      const wrapped = context?.wrapProcessLaunch({
        args: ["app-server"],
        cwd: "/runner/runs/control/workspace",
        environment: {},
        executable: "/opt/codex",
      });
      // The engine carries this Run's scope, by which the Runner finds and ends
      // whatever it starts; on Linux it also starts first to go under memory
      // pressure, and nothing else wraps it.
      const marked = {
        args: ["app-server"],
        cwd: "/runner/runs/control/workspace",
        environment: {
          [executionScopeVariable]: expect.stringMatching(
            new RegExp(`\\.${execute.context.runId}-${execute.context.bindingGeneration}$`, "u"),
          ),
        },
        executable: "/opt/codex",
      };
      expect(wrapped).toEqual(
        process.platform === "linux" && existsSync("/bin/sh")
          ? startFirstToGoUnderMemoryPressure(marked)
          : marked,
      );
      // The account's Runs may share one engine process.
      expect(context?.sharedEngine).toBeDefined();
      expect(context?.commandEnvironment[executionScopeVariable]).toBe(
        wrapped?.environment[executionScopeVariable],
      );
    } finally {
      await runtime.close();
    }
  });

  it.each([false, true])(
    "hands a Run without personal context nothing of Agent home (personal context: %s)",
    async (personalContext) => {
      const driver = new FakeHarnessDriver("claude");
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = configuredRuntime({
        environmentId,
        registry,
      });
      const base = executeCommand(environmentId, "claude");
      const execute = { ...base, context: { ...base.context, personalContext } };
      const agentHome = homeFolder(base).path;
      const underHome = (value: string | undefined) =>
        value !== undefined && (value === agentHome || value.startsWith(`${agentHome}/`));
      try {
        await reconcile(registry, execute);
        await runtime.handleCommand(execute, { send: async () => undefined });
        await waitUntil(() => driver.contexts.length === 1);
        const context = driver.context!;
        const handed = [
          ...context.writableRoots,
          context.workspacePath,
          ...Object.values(context.commandEnvironment),
        ];
        if (personalContext) {
          // The person's own Run works in Agent home, as before.
          expect(context.workspacePath).toBe(agentHome);
          expect(context.writableRoots).toContain(agentHome);
        } else {
          expect(handed.filter(underHome)).toEqual([]);
          expect(context.writableRoots).toEqual([context.workspacePath]);
        }
      } finally {
        await runtime.close();
      }
    },
  );

  it.each([true, false])(
    "works away from the Agent home computer in this Runner's workspace folder, with the Host's AGENTS.md and no Agent home (personal context: %s)",
    async (personalContext) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-away-")));
      const runnerData = join(root, "runner-data");
      await mkdir(runnerData);
      const workspace = join(runnerData, "workspace");
      const manager = new AgentHomeManager(createId("runner"), runnerData);
      const prepared: Parameters<AgentHomeManager["prepare"]>[0][] = [];
      const driver = new FakeHarnessDriver("claude");
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = configuredRuntime({
        environmentId,
        registry,
        workspacePrepare: async (input) => {
          prepared.push(input);
          return manager.prepare(input);
        },
      });
      const scans: unknown[] = [];
      runtime.observeAgentHomeSkills(async (_generation, scan) => {
        scans.push(scan);
      });
      const base = executeCommand(environmentId, "claude");
      const execute = RunnerCommandSchema.parse({
        ...base,
        context: { ...base.context, personalContext },
        workspace: { kind: "away", instructions: "THE_HOME_AGENTS_MD" },
      }) as typeof base;
      try {
        await reconcile(registry, execute);
        await runtime.handleCommand(execute, { send: async () => undefined });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        const context = driver.context!;
        expect(prepared).toEqual([
          expect.objectContaining({ workspace: execute.workspace, personalContext }),
        ]);
        if (personalContext) {
          // The same folder on every Run, so a native session keyed by it is found again: the
          // Runner's own, owner-only, never the account home.
          expect(context.workspacePath).toBe(workspace);
          expect(context.writableRoots).toEqual([workspace]);
          expect(context.instructions).toBe(
            formatAgentInstructions(awayInstructionsSource, "THE_HOME_AGENTS_MD"),
          );
          if (process.platform !== "win32")
            expect((await stat(workspace)).mode & 0o777).toBe(0o700);
          // Nothing of the person's was written to it.
          expect(await readdir(workspace)).toEqual([]);
        } else {
          expect(context.workspacePath).not.toBe(workspace);
          expect(context.writableRoots).toEqual([context.workspacePath]);
          expect(context.instructions).toBeUndefined();
          // Its own temporary folder: the workspace folder is not even created.
          await expect(stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        }
        // Opensteer's own skills load on every computer; the person's Agent home is not here.
        expect(context.skills?.skills.map((skill) => skill.fullName)).toContain(
          "opensteer:plugins",
        );
        expect(scans).toEqual([]);
        expect(execute.context.agentTools.tools).toContain("opensteer_plugin_publish");
        expect(context.platformGuide).toBe(execute.context.agentTools.instructions);
      } finally {
        await runtime.close();
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("gives its engine a Run-local proxy, never a Host token, and cuts it on interrupt", async () => {
    const seenAuthorization: (string | undefined)[] = [];
    const host = createServer((request, response) => {
      // Developer tools probe local listeners; record only this fake Host's MCP traffic.
      if (ignoreForeignTestRequest(request, response, (path) => path === "/internal/v1/mcp"))
        return;
      seenAuthorization.push(request.headers.authorization);
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: open\n\n");
    });
    host.listen(0, "127.0.0.1");
    await once(host, "listening");
    const address = host.address();
    if (!address || typeof address === "string") throw new Error("No fake Host address");
    const driver = new FakeHarnessDriver("test-driver", () => new HeldHarnessSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      registry,
      hostTransport: createHostTransport({
        mode: "development",
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
      }),
    });
    const execute = executeCommand(environmentId);
    const sink: RunnerMessageSink = { send: async () => undefined };
    try {
      await probeTestServer(host);
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => driver.contexts.length === 1);
      const context = driver.context!;
      expect(context.agentTools.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/agent-tools$/u);
      expect(context.agentTools.token).not.toBe(execute.context.runToken);

      const stream = await fetch(context.agentTools.url, {
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${context.agentTools.token}`,
        },
      });
      const reader = stream.body!.getReader();
      await reader.read();
      expect(seenAuthorization).toEqual([`Bearer ${execute.context.runToken}`]);

      await runtime.handleCommand(
        {
          commandId: createId("command"),
          correlationId: execute.correlationId,
          environmentId,
          runId: execute.context.runId,
          threadId: execute.context.threadId,
          type: "run.interrupt",
        },
        sink,
      );
      await expect(
        (async () => {
          for (;;) if ((await reader.read()).done) return "ended";
        })(),
      ).resolves.toBe("ended");
      const after = await fetch(context.agentTools.url, {
        body: "{}",
        headers: { authorization: `Bearer ${context.agentTools.token}` },
        method: "POST",
      }).then(
        (response) => response.status,
        () => "closed",
      );
      expect([403, "closed"]).toContain(after);
      expect(seenAuthorization).toHaveLength(1);
    } finally {
      await runtime.close();
      host.closeAllConnections();
      await new Promise<void>((resolve) => host.close(() => resolve()));
    }
  });

  it("advertises provider sign-in from driver capability on every supported profile", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-managed-authentication-test-"));
    const codexHome = join(temporaryRoot, "private", "codex");
    const codexSqliteHome = join(temporaryRoot, "cache", "codex-sqlite");
    await Promise.all([
      mkdir(codexHome, { recursive: true }),
      mkdir(codexSqliteHome, { recursive: true }),
    ]);
    const previousCodexHome = process.env.CODEX_HOME;
    const previousCodexSqliteHome = process.env.CODEX_SQLITE_HOME;
    process.env.CODEX_HOME = codexHome;
    process.env.CODEX_SQLITE_HOME = codexSqliteHome;
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("codex");
    const harnessInstanceId = createId("harnessInstance");
    const completed = deferred<{ readonly status: "ready" }>();
    registry.registerDriver({
      capabilities: fakeHarnessCapabilities,
      accessModes: fakeHarnessAccessModes,
      sources: fakeHarnessSources,
      authenticate: async (context) => {
        expect(context.workingDirectory).toBe(join(temporaryRoot, "private"));
        expect(context.environment.CODEX_HOME).toBe(codexHome);
        expect(context.environment.CODEX_SQLITE_HOME).toBe(codexSqliteHome);
        return {
          cancel: async () => undefined,
          challenge: {
            kind: "device-code",
            userCode: "OPEN-STEER",
            verificationUrl: "https://example.test/device",
          },
          result: completed.promise,
          status: "pending",
        };
      },
      configSchema: z.strictObject({}),
      create: async () => {
        throw new Error("Unexpected adapter creation");
      },
      environmentVariables: ["CODEX_HOME", "CODEX_SQLITE_HOME"],
      inspect: async () => ({
        detail: "Sign in to the test engine",
        status: "authentication-required",
      }),
      kind: driverKind,
    });
    const baseOptions = {
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-managed-authentication-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId: createId("environment"),
      harnesses: registry,
      dataDirectory: temporaryRoot,
      privateStateDirectory: join(temporaryRoot, "private"),
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => Promise.reject(new Error("Unexpected Workspace access")),
      },
    } as const;
    const localRuntime = runtimeWithLeaseGrants(baseOptions);
    const managedRuntime = runtimeWithLeaseGrants(baseOptions);
    const start = {
      action: "start" as const,
      methodId: "device-code",
      harness: {
        config: {},
        driverKind,
        id: harnessInstanceId,
        name: "Test engine",
        runtimeRevision: 1,
        sourceId: "test",
        stateKind: "ambient" as const,
      },
    };

    try {
      await expect(
        localRuntime.inspectHarnesses([start.harness], new AbortController().signal),
      ).resolves.toMatchObject([{ status: "authentication-required" }]);
      await expect(
        managedRuntime.inspectHarnesses([start.harness], new AbortController().signal),
      ).resolves.toMatchObject([{ status: "authentication-required" }]);
      await expect(
        managedRuntime.handleHarnessAuthentication({ ...start, methodId: "default" }),
      ).resolves.toMatchObject({
        harnessInstanceId,
        state: { challenge: { userCode: "OPEN-STEER" }, status: "pending" },
      });
      await vi.waitFor(async () => {
        await expect(
          managedRuntime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId,
          }),
        ).resolves.toMatchObject({
          state: { challenge: { userCode: "OPEN-STEER" }, status: "pending" },
        });
      });
      completed.resolve({ status: "ready" });
      await vi.waitFor(
        async () => {
          const response = await managedRuntime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId,
          });
          expect(response.state.status).toBe("ready");
        },
        { timeout: 5_000 },
      );
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (previousCodexSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = previousCodexSqliteHome;
      await Promise.all([localRuntime.close(), managedRuntime.close()]);
      await rm(temporaryRoot, { force: true, maxRetries: 5, recursive: true, retryDelay: 10 });
    }
  });

  it("projects provider state identities before publishing a harness catalog", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-catalog-privacy-test-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("private-catalog-test");
    const selection = ModelSelectionSchema.parse({
      modelId: "test-model",
      options: {},
      providerId: "test-provider",
    });
    registry.registerDriver({
      capabilities: fakeHarnessCapabilities,
      accessModes: fakeHarnessAccessModes,
      sources: fakeHarnessSources,
      configSchema: z.strictObject({}),
      create: async () => {
        throw new Error("Unexpected adapter creation");
      },
      inspect: async () => ({
        lightModel: selection,
        models: [
          {
            displayName: "Test model",
            isDefault: true,
            modelId: selection.modelId,
            options: [],
            providerId: selection.providerId,
          },
        ],
        status: "ready",
      }),
      kind: driverKind,
    });
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-catalog-privacy-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId: createId("environment"),
      harnesses: registry,
      dataDirectory: temporaryRoot,
      privateStateDirectory: join(temporaryRoot, "private"),
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => Promise.reject(new Error("Unexpected Workspace access")),
      },
    });

    const harnessInstanceId = createId("harnessInstance");
    // A profile that answered under a per-profile identity before stores
    // existed publishes that identity's projection so the Host can move its
    // Threads, and never the raw key.
    const legacyProfile = join(temporaryRoot, "private", "harness-profiles", harnessInstanceId);
    await mkdir(legacyProfile, { mode: 0o700, recursive: true });
    await writeFile(
      join(legacyProfile, "profile.json"),
      JSON.stringify({ authenticationEpoch: 1, stateId: "legacy" }),
    );

    try {
      const catalogs = await runtime.inspectHarnesses(
        [
          {
            config: {},
            driverKind,
            id: harnessInstanceId,
            name: "Private catalog test",
            runtimeRevision: 1,
            sourceId: "test",
            stateKind: "ambient",
          },
        ],
        new AbortController().signal,
      );
      expect(catalogs).toHaveLength(1);
      expect(catalogs[0]).toMatchObject({ lightModel: selection });
      expect(catalogs[0]).toMatchObject({
        continuationIdentity: {
          continuationKey: expect.stringMatching(/^runner:v1:/),
          driverKind,
        },
        status: "ready",
      });
      expect(JSON.stringify(catalogs)).not.toContain(temporaryRoot);
      expect(JSON.stringify(catalogs)).not.toContain("profile-state");
      expect(catalogs[0]).toMatchObject({
        supersededContinuationIdentities: [expect.stringMatching(/^runner:v1:/)],
      });
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("keeps an authenticated catalog ready when a driver returns invalid usage telemetry", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-invalid-usage-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("invalid-usage-test");
    registry.registerDriver({
      capabilities: fakeHarnessCapabilities,
      accessModes: fakeHarnessAccessModes,
      sources: fakeHarnessSources,
      configSchema: z.strictObject({}),
      create: async () => {
        throw new Error("Unexpected adapter creation");
      },
      inspect: async () => ({
        connections: [
          {
            authKind: "subscription",
            connectionSlot: "primary",
            label: "Subscription",
            status: "connected",
            usage: {
              limitReached: false,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [
                {
                  label: "Claude & GPT (shared) · Weekly",
                  resetsAt: "2026-11-07T00:00:00.000Z",
                  usedPercent: 40,
                },
              ],
            },
          },
          {
            authKind: "subscription",
            connectionSlot: "secondary",
            label: "Secondary",
            status: "connected",
            usage: {
              limitReached: false,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [
                {
                  label: "Gemini 5h",
                  resetsAt: "2026-11-01T05:00:00.000Z",
                  usedPercent: 25,
                },
              ],
            },
          },
        ],
        models: [
          {
            acceptsImages: false,
            displayName: "Demo",
            isDefault: true,
            modelId: catalogSelection.modelId,
            options: [],
            providerId: catalogSelection.providerId,
          },
        ],
        status: "ready",
      }),
      kind: driverKind,
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });

    try {
      const [catalog] = await runtime.inspectHarnesses(
        [harnessDefinition(driverKind, "Invalid usage", 1)],
        new AbortController().signal,
      );
      expect(catalog).toMatchObject({
        connections: [
          {
            authKind: "subscription",
            connectionSlot: "primary",
            label: "Subscription",
            status: "connected",
          },
          {
            authKind: "subscription",
            connectionSlot: "secondary",
            label: "Secondary",
            status: "connected",
            usage: {
              limitReached: false,
              observedAt: "2026-11-01T00:00:00.000Z",
              windows: [
                {
                  label: "Gemini 5h",
                  resetsAt: "2026-11-01T05:00:00.000Z",
                  usedPercent: 25,
                },
              ],
            },
          },
        ],
        models: [expect.objectContaining({ modelId: catalogSelection.modelId })],
        status: "ready",
      });
      expect(catalog?.connections[0]?.usage).toBeUndefined();
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("never infers authentication from a generic provider error", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-explicit-inspection-state-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("explicit-inspection-state-test");
    registry.registerDriver({
      capabilities: fakeHarnessCapabilities,
      accessModes: fakeHarnessAccessModes,
      sources: fakeHarnessSources,
      authenticate: async () => ({ status: "ready" }),
      configSchema: z.strictObject({}),
      create: async () => {
        throw new Error("Unexpected adapter creation");
      },
      inspect: async () => {
        throw new OpensteerError({ code: "forbidden", message: "Provider policy rejected access" });
      },
      kind: driverKind,
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });

    try {
      await expect(
        runtime.inspectHarnesses(
          [
            {
              config: {},
              driverKind,
              id: createId("harnessInstance"),
              name: "Explicit inspection state test",
              runtimeRevision: 1,
              sourceId: "test",
              stateKind: "ambient",
            },
          ],
          new AbortController().signal,
        ),
      ).resolves.toMatchObject([{ detail: "Provider policy rejected access", status: "error" }]);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("keeps an authoritative reconciliation alive when one desired profile is refused", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authoritative-reconcile-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authoritative-reconcile-test");
    registry.registerDriver(catalogDriver(driverKind));
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const poison = harnessDefinition(driverKind, "Poisoned", 2);
    const healthy = harnessDefinition(driverKind, "Healthy", 1);

    try {
      await expect(
        runtime.inspectHarnesses([poison, healthy], new AbortController().signal, true),
      ).resolves.toMatchObject([{ status: "ready" }, { status: "ready" }]);

      // A Host database rollback replays an older revision for one profile.
      const catalogs = await runtime.inspectHarnesses(
        [{ ...poison, runtimeRevision: 1 }, healthy],
        new AbortController().signal,
        true,
      );

      expect(catalogs).toHaveLength(2);
      expect(registry.state(poison.id)).toMatchObject({
        reason: expect.stringContaining("stale runtime revision"),
        status: "unavailable",
      });
      expect(registry.state(healthy.id)).toMatchObject({ status: "available" });
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("reports a private-state preparation failure as error catalogs instead of throwing", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-private-state-failure-"));
    const blockedRoot = join(temporaryRoot, "private");
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("private-state-failure-test");
    registry.registerDriver(catalogDriver(driverKind));
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: blockedRoot,
      registry,
    });
    // The Runner writes its CLI there as it starts, so the state is blocked afterwards.
    await rm(blockedRoot, { force: true, recursive: true });
    await writeFile(blockedRoot, "not a directory\n");

    try {
      await expect(
        runtime.inspectHarnesses(
          [harnessDefinition(driverKind, "Blocked", 1)],
          new AbortController().signal,
          true,
        ),
      ).resolves.toMatchObject([{ status: "error" }]);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("creates the voice directory during construction and allows immediate removal after close", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-voice-startup-"));
    const privateStateDirectory = join(root, "private");
    const voiceDirectory = join(privateStateDirectory, "voice");
    const pending = Promise.withResolvers<void>();
    const originalMkdir = fsPromises.mkdir;
    const asyncMkdir = vi.spyOn(fsPromises, "mkdir").mockImplementation(async (path, options) => {
      if (path === voiceDirectory) await pending.promise;
      return originalMkdir(path, options);
    });
    syncBuiltinESMExports();
    let runtime: RunnerRuntime | undefined;
    try {
      runtime = configuredRuntime({
        environmentId: createId("environment"),
        privateStateDirectory,
        registry: new HarnessRegistry(),
      });
      expect(existsSync(voiceDirectory)).toBe(true);
    } finally {
      pending.resolve();
      asyncMkdir.mockRestore();
      syncBuiltinESMExports();
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    }
    expect(existsSync(privateStateDirectory)).toBe(false);
  });

  it("keeps native preparation alive across catalog callers and inspects only after it is ready", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-native-preparation-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("native-preparation-test");
    const preparation = deferred<void>();
    const prepare = vi.fn(
      async (_context: Parameters<NonNullable<HarnessDriver["prepare"]>>[0]) => preparation.promise,
    );
    const inspect = vi.fn(async () => ({
      detail: "Sign in to continue",
      setupMethods: [{ kind: "device-code" as const, label: "Sign in", methodId: "login" }],
      status: "authentication-required" as const,
    }));
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => ({ status: "ready" }),
      inspect,
      prepare,
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Native preparation", 1);
    const shortCaller = new AbortController();

    try {
      await expect(runtime.inspectHarnesses([harness], shortCaller.signal, true)).resolves.toEqual([
        expect.objectContaining({
          harnessInstanceId: harness.id,
          models: [],
          setupMethods: [],
          status: "preparing",
        }),
      ]);
      shortCaller.abort(new Error("catalog caller expired"));

      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
      expect(prepare.mock.calls[0]?.[0].signal.aborted).toBe(false);
      expect(inspect).not.toHaveBeenCalled();

      preparation.resolve();
      await preparation.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(
        runtime.inspectHarnesses([harness], new AbortController().signal),
      ).resolves.toMatchObject([
        {
          detail: "Sign in to continue",
          models: [],
          setupMethods: [{ kind: "device-code", methodId: "login" }],
          status: "authentication-required",
        },
      ]);
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("cancels native preparation through profile removal and runtime shutdown", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-native-preparation-cleanup-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("native-preparation-cleanup-test");
    const preparationSignals: AbortSignal[] = [];
    const cleaned = vi.fn();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      prepare: async ({ signal }) => {
        preparationSignals.push(signal);
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        cleaned();
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const removed = harnessDefinition(driverKind, "Removed preparation", 1);
    const shutdown = harnessDefinition(driverKind, "Shutdown preparation", 1);
    let runtimeClosed = false;

    try {
      await expect(
        runtime.inspectHarnesses([removed, shutdown], new AbortController().signal, true),
      ).resolves.toMatchObject([{ status: "preparing" }, { status: "preparing" }]);
      await vi.waitFor(() => expect(preparationSignals).toHaveLength(2));

      await expect(
        runtime.handleHarnessAuthentication({ action: "remove", harness: removed }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      expect(preparationSignals.filter((signal) => signal.aborted)).toHaveLength(1);
      expect(cleaned).toHaveBeenCalledTimes(1);

      await runtime.close();
      runtimeClosed = true;
      expect(preparationSignals.every((signal) => signal.aborted)).toBe(true);
      expect(cleaned).toHaveBeenCalledTimes(2);
    } finally {
      if (!runtimeClosed) await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("logs private inspection stderr without publishing it in the harness catalog", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-inspection-diagnostic-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("inspection-diagnostic-test");
    const logged: {
      readonly details?: Readonly<Record<string, unknown>>;
      readonly message: string;
    }[] = [];
    registry.registerDriver({
      ...catalogDriver(driverKind),
      prepare: async () => {
        throw new OpensteerError({
          code: "timeout",
          details: { stderr: "Codex provider initialization stalled after loading configuration" },
          message: "Codex initialize timed out",
        });
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      logger: {
        error: (message, details) => void logged.push({ ...(details ? { details } : {}), message }),
        info: () => undefined,
      },
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Inspection diagnostic", 1);

    try {
      await expect(
        runtime.inspectHarnesses([harness], new AbortController().signal, true),
      ).resolves.toMatchObject([{ status: "preparing" }]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const catalogs = await runtime.inspectHarnesses([harness], new AbortController().signal);
      expect(catalogs).toMatchObject([{ detail: "Codex initialize timed out", status: "error" }]);
      expect(JSON.stringify(catalogs)).not.toContain("provider initialization stalled");
      expect(logged).toEqual([
        {
          details: {
            detail: "Codex initialize timed out",
            driverKind,
            harnessInstanceId: harness.id,
            stderr: "Codex provider initialization stalled after loading configuration",
          },
          message: "AI engine inspection failed",
        },
      ]);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("removes isolated provider state and leaves an ambient profile's provider files alone", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-profile-removal-"));
    const stateRoot = join(temporaryRoot, "private");
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("profile-removal-test");
    const removeProfile = vi.fn(async () => undefined);
    registry.registerDriver({ ...catalogDriver(driverKind), removeProfile });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: stateRoot,
      registry,
    });
    const isolated = {
      ...harnessDefinition(driverKind, "Isolated", 1),
      sourceId: "test",
      stateKind: "isolated" as const,
    };
    const ambient = harnessDefinition(driverKind, "Ambient", 1);
    const orphan = {
      ...harnessDefinition(driverKind, "Orphan", 1),
      sourceId: "test",
      stateKind: "isolated" as const,
    };

    try {
      await runtime.inspectHarnesses([isolated, ambient, orphan], new AbortController().signal);
      // The metadata write never landed for this profile.
      await rm(join(stateRoot, "harness-profiles", orphan.id, "profile.json"), { force: true });

      await expect(
        runtime.handleHarnessAuthentication({ action: "remove", harness: isolated }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      await expect(
        runtime.handleHarnessAuthentication({ action: "remove", harness: ambient }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      await expect(
        runtime.handleHarnessAuthentication({ action: "remove", harness: orphan }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });

      // Only the two isolated profiles own provider state a driver may clean up.
      expect(removeProfile).toHaveBeenCalledTimes(2);
      for (const profile of [isolated, ambient, orphan]) {
        await expect(stat(join(stateRoot, "harness-profiles", profile.id))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("keeps the store continuation identity across a logout and clears the entry", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-profile-logout-"));
    const stateRoot = join(temporaryRoot, "private");
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("profile-logout-test");
    registry.registerDriver({ ...catalogDriver(driverKind), logout: async () => undefined });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: stateRoot,
      registry,
    });
    const profile = harnessDefinition(driverKind, "Logout", 1);

    try {
      const [before] = await runtime.inspectHarnesses([profile], new AbortController().signal);
      await expect(
        runtime.handleHarnessAuthentication({ action: "logout", harness: profile }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      const [after] = await runtime.inspectHarnesses([profile], new AbortController().signal);

      expect(before?.status).toBe("ready");
      expect(after?.status).toBe("ready");
      expect(continuationKeyOf(after)).toBeDefined();
      // Credentials are the profile's; the native session store is the
      // environment's. Signing out replaces the first and never the second, so
      // a Thread keeps the provider conversation it already owns.
      expect(continuationKeyOf(after)).toBe(continuationKeyOf(before));
      // The logout leaves no entry behind, so a status read is honest.
      await expect(
        runtime.handleHarnessAuthentication({
          action: "read",
          driverKind,
          harnessInstanceId: profile.id,
        }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      await expect(stat(join(stateRoot, "harness-profiles", profile.id))).resolves.toBeDefined();
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("starts Runs of other tasks beside running ones, and refuses only past the 1,000 the wire can report", async () => {
    const driverKind = HarnessIdSchema.parse("run-count-test");
    const registry = new HarnessRegistry();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      create: async ({ instanceId }) => ({
        capabilities: fakeHarnessCapabilities,
        accessModes: fakeHarnessAccessModes,
        sources: fakeHarnessSources,
        close: async () => undefined,
        instanceId,
        resumeSession: async () => new BlockingHarnessSession(),
        startSession: async () => new BlockingHarnessSession(),
      }),
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    // One engine account for all of them: what is measured is the Runner's count, not accounts.
    const first = executeCommand(environmentId, driverKind);
    const commands = Array.from({ length: maxRunningRuns + 1 }, (_, index) => {
      if (index === 0) return first;
      const next = executeCommand(environmentId, driverKind);
      return {
        ...next,
        context: {
          ...next.context,
          harness: first.context.harness,
          harnessInstanceId: first.context.harnessInstanceId,
        },
      };
    });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    try {
      await reconcile(registry, first);
      // A second and a third Run, in other tasks, start while the first still runs: no count.
      for (const command of commands.slice(0, 3)) {
        await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      }
      await waitUntil(() => eventCount(messages, "run.started") === 3);
      for (const command of commands.slice(3, maxRunningRuns)) {
        await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      }
      // Past what a heartbeat can carry, a start is refused and offered again later; no hold.
      const refused = await runtime.handleCommand(commands[maxRunningRuns]!, sink);
      expect(refused).toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      expect(JSON.stringify(refused)).not.toContain("reason");
    } finally {
      await runtime.close();
    }
  });

  it("counts ended Runs the Host has yet to acknowledge against the 1,000 the attach list can carry", async () => {
    const driverKind = HarnessIdSchema.parse("run-count-settled-test");
    const registry = new HarnessRegistry();
    let completing = true;
    registry.registerDriver({
      ...catalogDriver(driverKind),
      create: async ({ instanceId }) => ({
        capabilities: fakeHarnessCapabilities,
        accessModes: fakeHarnessAccessModes,
        sources: fakeHarnessSources,
        close: async () => undefined,
        instanceId,
        resumeSession: async () =>
          completing ? new FakeHarnessSession() : new BlockingHarnessSession(),
        startSession: async () =>
          completing ? new FakeHarnessSession() : new BlockingHarnessSession(),
      }),
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const first = executeCommand(environmentId, driverKind);
    const commands = Array.from({ length: maxRunningRuns + 1 }, (_, index) => {
      if (index === 0) return first;
      const next = executeCommand(environmentId, driverKind);
      return {
        ...next,
        context: {
          ...next.context,
          harness: first.context.harness,
          harnessInstanceId: first.context.harnessInstanceId,
        },
      };
    });
    const ended = 401;
    // The Host never acknowledges. Even journals waiting for replay credit count.
    const sink: RunnerMessageSink = { send: async () => undefined };
    try {
      await reconcile(registry, first);
      for (const command of commands.slice(0, ended)) {
        await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      }
      await waitUntil(
        () =>
          runtime.activeRunIds().length === 0 &&
          runtime.attachInventory().filter((entry) => entry.terminal).length === ended,
      );
      completing = false;
      for (const command of commands.slice(ended, maxRunningRuns)) {
        await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      }
      // 599 running and 401 ended: one more would put 1,001 Runs on the next attach.
      const refused = await runtime.handleCommand(commands[maxRunningRuns]!, sink);
      expect(refused).toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      expect(runtime.attachInventory()).toHaveLength(maxRunningRuns);
    } finally {
      await runtime.close();
    }
  });

  it("has several reports of every Run of a large team on the way at once", async () => {
    const driverKind = HarnessIdSchema.parse("large-team-reports-test");
    const registry = new HarnessRegistry();
    const sessions: HeldHarnessSession[] = [];
    const start = async () => {
      const session = new HeldHarnessSession();
      sessions.push(session);
      return session;
    };
    registry.registerDriver({
      ...catalogDriver(driverKind),
      create: async ({ instanceId }) => ({
        capabilities: fakeHarnessCapabilities,
        accessModes: fakeHarnessAccessModes,
        sources: fakeHarnessSources,
        close: async () => undefined,
        instanceId,
        resumeSession: start,
        startSession: start,
      }),
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const first = executeCommand(environmentId, driverKind);
    const team = 200;
    const each = 5;
    // The Host reads everything and has committed nothing yet.
    const said = new Map<string, number>();
    const sink: RunnerMessageSink = {
      send: async (message) => {
        if (message.type === "runner.event" && message.event.type === "assistant.message")
          said.set(message.event.runId, (said.get(message.event.runId) ?? 0) + 1);
      },
    };
    try {
      await reconcile(registry, first);
      for (let index = 0; index < team; index += 1) {
        const next = index === 0 ? first : executeCommand(environmentId, driverKind);
        const { harness, harnessInstanceId } = first.context;
        await expect(
          runtime.handleCommand(
            { ...next, context: { ...next.context, harness, harnessInstanceId } },
            sink,
          ),
        ).resolves.toEqual({ status: "accepted" });
      }
      await waitUntil(() => sessions.length === team);
      for (let index = 0; index < each; index += 1)
        for (const session of sessions)
          session.publish({
            type: "assistant.message",
            data: {
              content: [{ type: "text", text: `Step ${index}` }],
              messageId: createId("message"),
            },
          });
      await waitUntil(
        () => [...said.values()].reduce((sum, count) => sum + count, 0) === team * each,
      );
      expect([...said.values()]).toEqual(Array.from({ length: team }, () => each));
    } finally {
      await runtime.close();
    }
  });

  it("refuses to sign an AI engine out or remove it while a Run is executing on it", async () => {
    const driverKind = HarnessIdSchema.parse("profile-busy-test");
    const registry = new HarnessRegistry();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      create: async ({ instanceId }) => ({
        capabilities: fakeHarnessCapabilities,
        accessModes: fakeHarnessAccessModes,
        sources: fakeHarnessSources,
        close: async () => undefined,
        instanceId,
        resumeSession: async () => new BlockingHarnessSession(),
        startSession: async () => new BlockingHarnessSession(),
      }),
      logout: async () => undefined,
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const harness = { ...execute.context.harness, id: execute.context.harnessInstanceId };
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };

    try {
      await reconcile(registry, execute);
      await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => hasEvent(messages, "run.started"));

      // The Host refuses both of these too, but its answer is a durable read
      // taken before the request was sent. This Runner is the one that knows
      // what is executing here now, so it is the last line.
      for (const action of ["logout", "remove"] as const) {
        await expect(
          runtime.handleHarnessAuthentication({ action, harness }),
        ).rejects.toMatchObject({ code: "conflict", retryable: true });
      }
      // Only the busy profile is held: an idle one on the same driver is not.
      await expect(
        runtime.handleHarnessAuthentication({
          action: "logout",
          harness: harnessDefinition(driverKind, "Idle", 1),
        }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });

      const interruptId = createId("command");
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: interruptId,
            correlationId: CorrelationIdSchema.parse(interruptId),
            environmentId,
            runId: execute.context.runId,
            threadId: execute.context.threadId,
            type: "run.interrupt",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => runtime.activeRunIds().length === 0);

      await expect(
        runtime.handleHarnessAuthentication({ action: "logout", harness }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
    } finally {
      await runtime.close();
    }
  });

  it("refuses Run admission while profile maintenance is in progress", async () => {
    const driverKind = HarnessIdSchema.parse("profile-maintenance-fence-test");
    const maintenanceStarted = deferred<void>();
    const finishMaintenance = deferred<void>();
    const registry = new HarnessRegistry();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      logout: async () => {
        maintenanceStarted.resolve(undefined);
        await finishMaintenance.promise;
      },
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const harness = { ...execute.context.harness, id: execute.context.harnessInstanceId };
    await reconcile(registry, execute);
    const logout = runtime.handleHarnessAuthentication({ action: "logout", harness });

    try {
      await maintenanceStarted.promise;

      await expect(
        runtime.handleCommand(execute, { send: async () => undefined }),
      ).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });

      finishMaintenance.resolve(undefined);
      await expect(logout).resolves.toMatchObject({ state: { status: "not-started" } });
    } finally {
      finishMaintenance.resolve(undefined);
      await logout.catch(() => undefined);
      await runtime.close();
    }
  });

  it("advertises the computer's bundled and downloaded versions without treating them as user installations", async () => {
    const registry = new HarnessRegistry();
    registry.registerDriver(catalogDriver(HarnessIdSchema.parse("pi")));
    registry.registerDriver({
      ...catalogDriver(HarnessIdSchema.parse("antigravity")),
      downloadedVersion: "1.5.31",
    });
    registry.registerDriver(catalogDriver(HarnessIdSchema.parse("acp")));
    const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
    try {
      const drivers = RunnerAgentsModuleSchema.shape.harnessDrivers.parse(
        await runtime.harnessDrivers(),
      );
      expect(drivers).toMatchObject([
        { managedRuntime: { kind: "bundled", version: harnessRuntimeVersion("pi") } },
        { managedRuntime: { kind: "downloaded", version: "1.5.31" } },
        { driverKind: "acp" },
      ]);
      expect(drivers[2]).not.toHaveProperty("managedRuntime");
      expect(drivers.every((driver) => !driver.installation)).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it("refuses an installed-engine update while an affected Run is active", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-busy-test");
    const driver = {
      ...catalogDriver(driverKind),
      create: async ({ instanceId }: { readonly instanceId: HarnessInstanceId }) => ({
        capabilities: fakeHarnessCapabilities,
        accessModes: fakeHarnessAccessModes,
        sources: fakeHarnessSources,
        close: async () => undefined,
        instanceId,
        resumeSession: async () => new BlockingHarnessSession(),
        startSession: async () => new BlockingHarnessSession(),
      }),
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/bin/true",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          native: { executableBasename: "true", updateArgs: ["--version"] },
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    try {
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(messages, "run.started"));
      const updateId = createId("command");
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: updateId,
            correlationId: CorrelationIdSchema.parse(updateId),
            driverKind,
            environmentId,
            type: "harness.update",
          }),
          sink,
        ),
      ).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
    } finally {
      const interruptId = createId("command");
      await runtime.handleCommand(
        RunnerCommandSchema.parse({
          commandId: interruptId,
          correlationId: CorrelationIdSchema.parse(interruptId),
          environmentId,
          runId: execute.context.runId,
          threadId: execute.context.threadId,
          type: "run.interrupt",
        }),
        sink,
      );
      await waitUntil(() => runtime.activeRunIds().length === 0);
      await runtime.close();
    }
  });

  it("advertises a valid engine inventory on a computer with no CLIs on PATH", async () => {
    vi.stubEnv("PATH", "");
    const registry = createHarnessRegistry(
      harnessKindRecord((kind) => `/opt/fake/${kind}`),
      { nodeExecutable: process.execPath, runtimeCacheDirectory: testPrivateStateRoot },
    );
    const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
    try {
      const drivers = await runtime.harnessDrivers();
      expect(RunnerAgentsModuleSchema.shape.harnessDrivers.parse(drivers)).toHaveLength(
        harnessCatalog.length,
      );
      for (const entry of harnessCatalog) {
        const advertised = drivers.find(({ driverKind }) => driverKind === entry.kind);
        if (entry.runtime.shape === "installed") {
          expect(advertised).toMatchObject({
            driverKind: entry.kind,
            install: expect.objectContaining({
              status: expect.stringMatching(/^(available|manual)$/u),
            }),
            readiness: "unavailable",
            reason: expect.stringContaining(entry.runtime.installUrl),
          });
          expect(advertised).not.toHaveProperty("sources");
          expect(advertised).not.toHaveProperty("accessModes");
          expect(advertised).not.toHaveProperty("steering");
          if (advertised?.readiness === "unavailable") {
            expect(advertised.reason).not.toContain("managed");
          }
        } else {
          expect(advertised).toMatchObject({ readiness: "runtime-check" });
          expect(advertised).not.toHaveProperty("install");
        }
      }
      expect(registry.driverSources(HarnessIdSchema.parse("codex"))).toEqual(
        expect.arrayContaining([expect.objectContaining({ stateKinds: ["isolated"] })]),
      );
      expect(
        registry
          .driverSources(HarnessIdSchema.parse("codex"))
          ?.some((source) => source.stateKinds.includes("ambient")),
      ).toBe(false);
    } finally {
      await runtime.close();
      vi.unstubAllEnvs();
    }
  });

  it("advertises installation inspection after connect without awaiting a slow probe", async () => {
    const driverKind = HarnessIdSchema.parse("installed-inspection-background-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/test/engine",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const inspection = deferred<Awaited<ReturnType<HarnessRegistry["driverInstallation"]>>>();
    vi.spyOn(registry, "driverInstallation").mockImplementation(() => inspection.promise);
    const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };

    try {
      await expect(runtime.harnessDrivers()).resolves.toMatchObject([
        { driverKind, readiness: "configured" },
      ]);
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        sink,
      );
      inspection.resolve({
        descriptor: {
          latestVersion: "2.0.0",
          scope: "all",
          update: "available",
          version: "1.0.0",
        },
      });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-installation" &&
            message.installation.latestVersion === "2.0.0",
        ),
      );
    } finally {
      inspection.resolve(undefined);
      await runtime.close();
    }
  });

  describe("an engine whose version could not be read", () => {
    type Read = Awaited<ReturnType<HarnessRegistry["driverInstallation"]>>;
    const answer: Read = {
      descriptor: { latestVersion: null, scope: "all", update: "manual", version: "1.2.3" },
    };
    function unreadable(failures: number, answers: readonly Read[] = []) {
      const driverKind = HarnessIdSchema.parse("codex");
      const driver = catalogDriver(driverKind);
      const registry = new HarnessRegistry();
      registry.registerDriver(
        driver,
        { status: "configured" },
        {
          create: () => driver,
          locate: () => "/test/engine",
          missing: "Engine missing",
          scope: "all",
          update: {
            executableName: "Test engine",
            minimumVersion: "1.0.0",
            version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
          },
        },
      );
      const read = vi.spyOn(registry, "driverInstallation").mockImplementation(async () => {
        if (read.mock.calls.length <= failures)
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        return answers[read.mock.calls.length - 1] ?? answer;
      });
      const logger = { error: vi.fn(), info: vi.fn() };
      const runtime = configuredRuntime({
        environmentId: createId("environment"),
        logger,
        registry,
      });
      const versions: (string | null)[] = [];
      const start = async () => {
        await runtime.attach(
          {
            ...testConnectionFence,
            leaseMs: 60_000,
            results: [],
            type: "host.executions.attached",
          },
          {
            send: async (message) => {
              if (message.type === "runner.harness-installation")
                versions.push(message.installation.version);
            },
          },
        );
        vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
        await runtime.harnessDrivers();
        await vi.advanceTimersByTimeAsync(0);
      };
      const unread = () =>
        logger.error.mock.calls.flatMap(([message, fields]) =>
          message === "AI engine version could not be read" ? [fields] : [],
        );
      return { read, runtime, start, unread, versions };
    }

    it("is asked again after 1, 2 and 4 seconds, until it answers", async () => {
      const { read, runtime, start, unread, versions } = unreadable(3);
      try {
        await start();
        expect(read).toHaveBeenCalledTimes(1);
        for (const [index, seconds] of [1, 2, 4].entries()) {
          await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1);
          expect(read).toHaveBeenCalledTimes(index + 1);
          expect(versions).toEqual([]);
          await vi.advanceTimersByTimeAsync(1);
          expect(read).toHaveBeenCalledTimes(index + 2);
        }
        expect(versions).toEqual(["1.2.3"]);
        expect(unread()).toEqual(
          [1_000, 2_000, 4_000].map((retryInMs) => ({
            detail: expect.stringContaining("timeout"),
            driverKind: "codex",
            retryInMs,
          })),
        );
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(read).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
        await runtime.close();
      }
    });

    it("keeps its version when only its package manager is slow, which is asked again", async () => {
      const slow = { ...answer, ownerError: new DOMException("aborted", "TimeoutError") };
      const known = {
        descriptor: { ...answer.descriptor, latestVersion: "2.0.0", update: "available" as const },
      };
      const { read, runtime, start, unread, versions } = unreadable(0, [slow, known, slow, known]);
      try {
        await start();
        expect(versions).toEqual(["1.2.3"]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(versions).toEqual(["1.2.3", "1.2.3"]);
        expect((await runtime.harnessDrivers())[0]?.installation?.update).toBe("available");
        // The third look is slow again: the update known before it stays.
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(3);
        expect((await runtime.harnessDrivers())[0]?.installation?.update).toBe("available");
        expect(unread()).toEqual([]);
      } finally {
        vi.useRealTimers();
        await runtime.close();
      }
    });

    it("is left to the regular look after ten minutes, and never asked once the Runner stops", async () => {
      const broken = unreadable(Infinity);
      const stopped = unreadable(Infinity);
      try {
        await broken.start();
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        expect(broken.read).toHaveBeenCalledTimes(15);
        expect(broken.unread().at(-1)).not.toHaveProperty("retryInMs");

        vi.useRealTimers();
        await stopped.start();
        await stopped.runtime.close();
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(stopped.read).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        await broken.runtime.close();
        await stopped.runtime.close();
      }
    });
  });

  it.each(["all", "ambient"] as const)(
    "drops the old version and update controls when a CLI disappears (%s)",
    async (scope) => {
      let present = true;
      const kind = HarnessIdSchema.parse(scope === "ambient" ? "codex" : "grok");
      const driver = catalogDriver(kind);
      const registry = new HarnessRegistry();
      registry.registerDriver(
        driver,
        { status: "configured" },
        {
          create: () => driver,
          locate: () => (present ? process.execPath : undefined),
          copies: () => (present ? [process.execPath] : []),
          version: async () => "1.0.0",
          missing: "CLI missing",
          install: () => ({ descriptor: { status: "available" } }),
          scope,
          update: {
            executableName: "Test engine",
            minimumVersion: "1.0.0",
            version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
          },
        },
      );
      const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
      const messages: RunnerOperationalReport[] = [];
      try {
        await runtime.attach(
          {
            ...testConnectionFence,
            leaseMs: 60_000,
            results: [],
            type: "host.executions.attached",
          },
          { send: async (message) => void messages.push(message) },
        );
        await runtime.harnessDrivers();
        await waitUntil(() =>
          messages.some((message) => message.type === "runner.harness-installation"),
        );
        expect((await runtime.harnessDrivers())[0]?.installation).toBeDefined();
        present = false;
        const [missing] = await runtime.harnessDrivers();
        expect(missing).not.toHaveProperty("installation");
        if (scope === "all") {
          expect(missing).toMatchObject({
            readiness: "unavailable",
            install: { status: "available" },
          });
        } else {
          expect(missing).toMatchObject({
            readiness: "configured",
            managedRuntime: { kind: "bundled" },
          });
          expect(missing).not.toHaveProperty("install");
        }
      } finally {
        await runtime.close();
      }
    },
  );

  it("refreshes only affected accounts when a scheduled check finds a new CLI behind the same launcher", async () => {
    const kind = HarnessIdSchema.parse("codex");
    const driver = catalogDriver(kind);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let version = "1.0.0";
    const registry = new HarnessRegistry({
      installationResolver: new EngineInstallationResolver({
        run: async () => ({ code: 0, stderr: "", stdout: version }),
      }),
    });
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => process.execPath,
        missing: "CLI missing",
        scope: "ambient",
        update: {
          executableName: "Test CLI",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const personal = harnessDefinition(kind, "Personal", 1);
    const managed = { ...harnessDefinition(kind, "Managed", 1), stateKind: "isolated" as const };
    await registry.reconcileInstances([personal, managed]);
    const recycle = vi.spyOn(registry, "recycle");
    const messages: RunnerOperationalReport[] = [];
    const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
    try {
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        { send: async (message) => void messages.push(message) },
      );
      await runtime.harnessDrivers();
      await waitUntil(() =>
        messages.some((message) => message.type === "runner.harness-installation"),
      );
      expect(recycle).not.toHaveBeenCalled();
      version = "1.1.0";
      // Only the program the launcher runs changed. Its path and stat key are identical.
      expect((await registry.driverInstallation(kind))?.descriptor.version).toBe("1.0.0");
      vi.advanceTimersByTime(30 * 60_000);
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-installation" &&
            message.installation.version === version,
        ),
      );
      expect(
        messages.filter((message) => message.type === "runner.harness-catalog-invalidated"),
      ).toEqual([{ type: "runner.harness-catalog-invalidated", harnessInstanceId: personal.id }]);
      expect(recycle.mock.calls).toEqual([[personal.id]]);
    } finally {
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it("reserves an installed engine before resolving it and releases rejected reservations", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-reservation-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/test/engine",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    await reconcile(registry, execute);
    const inspectionStarted = deferred<void>();
    const inspection = deferred<Awaited<ReturnType<HarnessRegistry["driverInstallation"]>>>();
    vi.spyOn(registry, "driverInstallation").mockImplementation(() => {
      inspectionStarted.resolve(undefined);
      return inspection.promise;
    });
    const sink: RunnerMessageSink = { send: async () => undefined };
    const firstUpdate = runtime.handleCommand(updateCommand(environmentId, driverKind), sink);

    try {
      await inspectionStarted.promise;
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      await expect(runtime.handleCommand(execute, sink)).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      await expect(
        runtime.handleHarnessAuthentication({
          action: "start",
          harness: { ...execute.context.harness, id: execute.context.harnessInstanceId },
          methodId: "default",
        }),
      ).rejects.toMatchObject({ code: "conflict", retryable: true });

      inspection.resolve(undefined);
      await expect(firstUpdate).resolves.toMatchObject({
        error: { code: "not_found", retryable: false },
        status: "rejected",
      });
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({ error: { code: "not_found" }, status: "rejected" });
    } finally {
      inspection.resolve(undefined);
      await firstUpdate.catch(() => undefined);
      await runtime.close();
    }
  });

  it("turns on this computer's automatic updates without running an installer and checks the same exact release a day later", async () => {
    const directory = await mkdtemp(join(tmpdir(), "engine-preference-"));
    const versionFile = join(directory, "version");
    await writeFile(versionFile, "1.0.0");
    const driverKind = HarnessIdSchema.parse("installed-scheduled-test");
    const registry = new HarnessRegistry();
    registry.registerDriver(catalogDriver(driverKind), { status: "configured" });
    const environmentId = createId("environment");
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const reports = () =>
      messages.flatMap((message) =>
        message.type === "runner.harness-installation" ? [message.installation] : [],
      );
    const plan = {
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '2.0.0')", versionFile],
      executable: process.execPath,
      environment: {},
      serializationKey: "npm",
      installationKey: "npm:scheduled-test",
      targetVersion: "2.0.0",
    };
    let changedDuringReservation = true;
    vi.spyOn(registry, "driverInstallation").mockImplementation(async () => {
      const version = await readFile(versionFile, "utf8");
      // The registry can move after the Runner advertises an update but before
      // the installer takes its turn. Never install the new version immediately.
      const targetVersion =
        changedDuringReservation && reports().at(-1)?.update === "updating"
          ? "2.0.1"
          : plan.targetVersion;
      return {
        descriptor: {
          version,
          scope: "all",
          latestVersion: targetVersion,
          update: version === "1.0.0" ? "available" : "current",
        },
        plan: { ...plan, targetVersion },
      };
    });
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const runtime = configuredRuntime({
      environmentId,
      registry,
      privateStateDirectory: directory,
    });
    try {
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        sink,
      );
      const preference = (enabled: boolean) =>
        runtime.handleCommand(automaticUpdatesCommand(environmentId, enabled), sink);
      expect(await preference(true)).toEqual({ status: "accepted" });
      // Reported before the command is accepted, so the Host's answer already has it.
      expect(reports().at(-1)).toMatchObject({ automaticUpdates: true, update: "available" });
      expect(await readFile(versionFile, "utf8")).toBe("1.0.0");
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      vi.advanceTimersByTime(30 * 60_000);
      await vi.waitFor(() =>
        expect(reports().at(-1)).toMatchObject({
          latestVersion: "2.0.1",
          update: "available",
          automaticUpdates: true,
        }),
      );
      expect(reports().some((report) => report.update === "failed")).toBe(false);
      expect(await readFile(versionFile, "utf8")).toBe("1.0.0");
      changedDuringReservation = false;
      vi.advanceTimersByTime(30 * 60_000);
      await vi.waitFor(() =>
        expect(reports().at(-1)).toMatchObject({
          latestVersion: "2.0.0",
          update: "available",
        }),
      );
      expect(await readFile(versionFile, "utf8")).toBe("1.0.0");
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      vi.advanceTimersByTime(30 * 60_000);
      await vi.waitFor(
        () =>
          expect(reports()).toContainEqual(
            expect.objectContaining({
              version: "2.0.0",
              update: "succeeded",
              automaticUpdates: true,
            }),
          ),
        { timeout: 5000 },
      );
      expect(await readFile(versionFile, "utf8")).toBe("2.0.0");
      await vi.waitFor(async () => expect(await preference(false)).toEqual({ status: "accepted" }));
      expect(reports().at(-1)).toMatchObject({ automaticUpdates: false, update: "current" });
    } finally {
      await runtime.close();
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("takes an older Home's per-engine switch as the computer's one preference", async () => {
    const directory = await mkdtemp(join(tmpdir(), "engine-preference-legacy-"));
    const first = HarnessIdSchema.parse("installed-legacy-first");
    const second = HarnessIdSchema.parse("installed-legacy-second");
    const registry = new HarnessRegistry();
    for (const kind of [first, second])
      registry.registerDriver(catalogDriver(kind), { status: "configured" });
    const environmentId = createId("environment");
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const installed = join(directory, "installed");
    vi.spyOn(registry, "driverInstallation").mockImplementation(async (kind) => ({
      descriptor: { latestVersion: "2.0.0", scope: "all", update: "available", version: "1.0.0" },
      plan: {
        // Never runs: a preference changes nothing installed.
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", installed],
        environment: {},
        executable: process.execPath,
        installationKey: `npm:${kind}`,
        serializationKey: "npm",
        targetVersion: "2.0.0",
      },
    }));
    const runtime = configuredRuntime({
      environmentId,
      registry,
      privateStateDirectory: directory,
    });
    try {
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        sink,
      );
      const legacy = RunnerCommandSchema.parse({
        ...updateCommand(environmentId, first),
        automaticUpdates: true,
      });
      expect(await runtime.handleCommand(legacy, sink)).toEqual({ status: "accepted" });
      const reported = new Map(
        messages.flatMap((message) =>
          message.type === "runner.harness-installation"
            ? [[message.driverKind, message.installation] as const]
            : [],
        ),
      );
      for (const kind of [first, second])
        expect(reported.get(kind), kind).toMatchObject({
          automaticUpdates: true,
          update: "available",
          version: "1.0.0",
        });
      await expect(readFile(installed)).rejects.toThrow();
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("puts the previous version back when an automatic update leaves an engine that does not start", async () => {
    const directory = await mkdtemp(join(tmpdir(), "engine-does-not-start-"));
    const versionFile = join(directory, "version");
    await writeFile(versionFile, "1.0.0");
    const driverKind = HarnessIdSchema.parse("installed-broken-update");
    const registry = new HarnessRegistry();
    registry.registerDriver(catalogDriver(driverKind), { status: "configured" });
    await registry.upsertInstance({
      config: {},
      driverKind,
      id: createId("harnessInstance"),
      name: "Test engine",
      runtimeRevision: 1,
      sourceId: "test",
      stateKind: "ambient",
    });
    vi.spyOn(registry, "installationAffects").mockReturnValue(true);
    // The new version still prints what it is, and does nothing else.
    vi.spyOn(registry, "inspectDefinition").mockImplementation(async () => {
      if ((await readFile(versionFile, "utf8")) === "2.0.0")
        throw new Error("The engine exited with code 132");
      return { status: "authentication-required", detail: "Sign in", setupMethods: [] };
    });
    vi.spyOn(registry, "driverInstallation").mockImplementation(async () => {
      const version = await readFile(versionFile, "utf8");
      return {
        descriptor: {
          version,
          scope: "all",
          latestVersion: "2.0.0",
          update: version === "2.0.0" ? "current" : "available",
        },
        plan: {
          args: [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], process.argv[2].split('@')[1])",
            versionFile,
            "engine@2.0.0",
          ],
          executable: process.execPath,
          environment: {},
          serializationKey: "npm",
          installationKey: "npm:broken-update",
          targetVersion: "2.0.0",
        },
      };
    });
    const environmentId = createId("environment");
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const runtime = configuredRuntime({
      automaticEngineUpdates: true,
      environmentId,
      registry,
      privateStateDirectory: directory,
    });
    try {
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        sink,
      );
      const outcome = () =>
        messages
          .flatMap((message) =>
            message.type === "runner.harness-installation" ? [message.installation] : [],
          )
          .at(-1);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await vi.waitFor(() => expect(outcome()).toMatchObject({ automaticUpdates: true }));
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await vi.waitFor(() => expect(outcome()).toMatchObject({ update: "failed" }), {
        timeout: 5_000,
      });
      expect(outcome()).toMatchObject({
        version: "1.0.0",
        detail: "Version 2.0.0 did not start, so 1.0.0 is back.",
      });
      expect(await readFile(versionFile, "utf8")).toBe("1.0.0");
    } finally {
      vi.useRealTimers();
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports a preference changed mid-update on that engine without touching its progress", async () => {
    const directory = await mkdtemp(join(tmpdir(), "engine-preference-updating-"));
    const finish = join(directory, "finish");
    const driverKind = HarnessIdSchema.parse("installed-preference-updating");
    const registry = new HarnessRegistry();
    registry.registerDriver(catalogDriver(driverKind), { status: "configured" });
    const environmentId = createId("environment");
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const reports = () =>
      messages.flatMap((message) =>
        message.type === "runner.harness-installation" ? [message.installation] : [],
      );
    const available = {
      descriptor: {
        latestVersion: "2.0.0",
        scope: "all" as const,
        update: "available" as const,
        version: "1.0.0",
      },
      plan: {
        // Holds the update open until the test lets it fail, changing nothing.
        args: [
          "-e",
          "const fs = require('node:fs'); const wait = () => fs.existsSync(process.argv[1]) ? process.exit(1) : setTimeout(wait, 20); wait();",
          finish,
        ],
        environment: {},
        executable: process.execPath,
        installationKey: "npm:preference-updating",
        serializationKey: "npm",
        targetVersion: "2.0.0",
      },
    };
    let midway: AbortSignal | undefined;
    vi.spyOn(registry, "driverInstallation").mockImplementation(async (_kind, signal, mode) => {
      if (mode === "cached") {
        // Asked for during the update, and slower than it.
        midway = signal;
        await once(signal!, "abort");
      }
      return available;
    });
    const runtime = configuredRuntime({
      environmentId,
      registry,
      privateStateDirectory: directory,
    });
    try {
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        sink,
      );
      expect(await runtime.handleCommand(updateCommand(environmentId, driverKind), sink)).toEqual({
        status: "accepted",
      });
      expect(reports().at(-1)).toMatchObject({ automaticUpdates: false, update: "updating" });

      expect(
        await runtime.handleCommand(automaticUpdatesCommand(environmentId, true), sink),
      ).toEqual({ status: "accepted" });
      expect(reports().at(-1)).toMatchObject({ automaticUpdates: true, update: "updating" });
      const listed = (await runtime.harnessDrivers()).find(
        (driver) => driver.driverKind === driverKind,
      );
      expect(listed?.installation).toMatchObject({ automaticUpdates: true, update: "updating" });

      // The outcome was built from the report taken before the change.
      await writeFile(finish, "");
      await vi.waitFor(
        () => expect(reports().at(-1)).toMatchObject({ automaticUpdates: true, update: "failed" }),
        { timeout: 4_000 },
      );
      // Its answer, "available", would have replaced the failure.
      expect(midway?.aborted).toBe(true);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("allows an installed-engine update after sign-in has finished", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-update-auth-"));
    const executable = join(root, "test-engine");
    await writeFile(
      executable,
      '#!/bin/sh\nfile="$0.version"\nif [ "$1" = "--version" ]; then echo "1.0.$(cat "$file" 2>/dev/null || echo 0)"; exit 0; fi\necho $(($(cat "$file" 2>/dev/null || echo 0)+1)) > "$file"\n',
      { mode: 0o755 },
    );
    const driverKind = HarnessIdSchema.parse("installed-update-finished-auth-test");
    const authenticated = deferred<void>();
    const driver = {
      ...catalogDriver(driverKind),
      authenticate: async () => {
        authenticated.resolve(undefined);
        return { status: "ready" as const };
      },
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => executable,
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          native: { executableBasename: "test-engine", updateArgs: ["update"] },
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const harness = { ...execute.context.harness, id: execute.context.harnessInstanceId };
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    await reconcile(registry, execute);

    try {
      await runtime.handleHarnessAuthentication({ action: "start", harness, methodId: "default" });
      await authenticated.promise;
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      await expect(
        runtime.handleHarnessAuthentication({
          action: "read",
          driverKind,
          harnessInstanceId: harness.id,
        }),
      ).resolves.toMatchObject({ state: { status: "ready" } });
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-installation" &&
            message.installation.update === "succeeded",
        ),
      );
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("holds an installed-engine update while a run of that engine is active on a worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-update-worker-"));
    const executable = join(root, "test-engine");
    await writeFile(
      executable,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; fi\nexit 0\n',
      { mode: 0o755 },
    );
    const driverKind = HarnessIdSchema.parse("installed-update-worker-run-test");
    const session = new HeldHarnessSession();
    const base = catalogDriver(driverKind);
    const driver: HarnessDriver = {
      ...base,
      create: async (context) => ({
        ...(await base.create(context)),
        startSession: async () => session,
      }),
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => executable,
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          native: { executableBasename: "test-engine", updateArgs: ["update"] },
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    // The run is placed on a worker: its engine executes the shared copy there.
    const pool = new WorkerPlacement(new PccClient("test"));
    vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
    vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
    vi.spyOn(pool, "enabled").mockReturnValue(true);
    vi.spyOn(pool, "sweep").mockResolvedValue();
    const place = vi.spyOn(pool, "place").mockResolvedValue({
      command: {
        credentials: {},
        executable,
        store: root,
        links: [],
        homeVariable: "TEST",
      },
      maxUntil: "2026-12-30T00:00:00.000Z",
      finish: async () => ({ oom: false }),
      wrap: (launch) => launch,
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const sink: RunnerMessageSink = { send: async () => undefined };
    await reconcile(registry, execute);
    try {
      await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => place.mock.calls.length === 1);
      await waitUntil(() => runtime.activeRunIds().length === 1);
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({
        error: {
          code: "conflict",
          message: "This AI engine is in use. End its active run before updating.",
          retryable: true,
        },
        status: "rejected",
      });
      session.publish({ data: { status: "completed" }, type: "run.completed" });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("stops an expired sign-in before updating its installed engine", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-expired-auth-test");
    const authenticationStarted = deferred<void>();
    let authenticationProcess: ReturnType<typeof spawn> | undefined;
    const cancel = vi.fn(async () => {
      const child = authenticationProcess;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await once(child, "exit");
    });
    const driver = {
      ...catalogDriver(driverKind),
      authenticate: async () => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1_000)"], {
          stdio: "ignore",
        });
        authenticationProcess = child;
        await once(child, "spawn");
        authenticationStarted.resolve(undefined);
        return {
          cancel,
          challenge: {
            kind: "device-code" as const,
            userCode: "OPEN-STEER",
            verificationUrl: "https://example.test/device",
          },
          result: new Promise<never>(() => undefined),
          status: "pending" as const,
        };
      },
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/test/engine",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    let inspected = false;
    vi.spyOn(registry, "driverInstallation").mockImplementation(async () => {
      const updated = inspected;
      inspected = true;
      return {
        descriptor: {
          latestVersion: "2.0.0",
          scope: "all",
          update: updated ? "current" : "available",
          version: updated ? "2.0.0" : "1.0.0",
        },
        plan: {
          args: [
            "-e",
            "const pid = Number(process.argv[1]); try { process.kill(pid, 0); process.exit(2); } catch {}",
            String(authenticationProcess?.pid),
          ],
          environment: {},
          executable: process.execPath,
          serializationKey: "test:expired-auth-update",
        },
      };
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const harness = { ...execute.context.harness, id: execute.context.harnessInstanceId };
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    await reconcile(registry, execute);

    try {
      await runtime.handleHarnessAuthentication({
        action: "start",
        harness,
        methodId: "device-code",
      });
      await authenticationStarted.promise;
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { status: "pending" } });
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 15 * 60_000 + 1);

      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-installation" &&
            (message.installation.update === "succeeded" ||
              message.installation.update === "failed"),
        ),
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(authenticationProcess?.exitCode ?? authenticationProcess?.signalCode).not.toBeNull();
      expect(
        messages.find(
          (message) =>
            message.type === "runner.harness-installation" &&
            (message.installation.update === "succeeded" ||
              message.installation.update === "failed"),
        ),
      ).toMatchObject({ installation: { update: "succeeded" } });
    } finally {
      vi.useRealTimers();
      await cancel();
      await runtime.close();
    }
  });

  it("refuses an installed-engine update when its expired sign-in cannot stop", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-auth-stop-failure-test");
    const authenticationStarted = deferred<void>();
    let authenticationProcess: ReturnType<typeof spawn> | undefined;
    const cancel = vi.fn(async () => {
      throw new Error("sign-in process did not stop");
    });
    const driver = {
      ...catalogDriver(driverKind),
      authenticate: async () => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1_000)"], {
          stdio: "ignore",
        });
        authenticationProcess = child;
        await once(child, "spawn");
        authenticationStarted.resolve(undefined);
        return {
          cancel,
          challenge: {
            kind: "device-code" as const,
            userCode: "OPEN-STEER",
            verificationUrl: "https://example.test/device",
          },
          result: once(child, "exit").then(
            () => ({ detail: "Sign-in stopped", status: "failed" }) as const,
          ),
          status: "pending" as const,
        };
      },
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/test/engine",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const inspectInstallation = vi
      .spyOn(registry, "driverInstallation")
      .mockResolvedValue(undefined);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const harness = { ...execute.context.harness, id: execute.context.harnessInstanceId };
    const sink: RunnerMessageSink = { send: async () => undefined };
    await reconcile(registry, execute);

    try {
      await runtime.handleHarnessAuthentication({
        action: "start",
        harness,
        methodId: "device-code",
      });
      await authenticationStarted.promise;
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { status: "pending" } });
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 15 * 60_000 + 1);

      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({
        error: {
          code: "conflict",
          message: "Opensteer couldn't stop the sign-in in progress; try again",
          retryable: true,
        },
        status: "rejected",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(authenticationProcess?.exitCode ?? authenticationProcess?.signalCode).toBeNull();
      await expect(
        runtime.handleHarnessAuthentication({
          action: "read",
          driverKind,
          harnessInstanceId: harness.id,
        }),
      ).resolves.toMatchObject({ state: { status: "pending" } });
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(inspectInstallation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      const child = authenticationProcess;
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await once(child, "exit");
      }
      await runtime.close();
    }
  });

  it("keeps an expired sign-in reserved after update shutdown times out", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-auth-stop-timeout-test");
    const authenticationStarted = deferred<void>();
    const allowShutdown = deferred<void>();
    let authenticationProcess: ReturnType<typeof spawn> | undefined;
    const cancel = vi.fn(async () => {
      await allowShutdown.promise;
      const child = authenticationProcess;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await once(child, "exit");
    });
    const driver = {
      ...catalogDriver(driverKind),
      authenticate: async () => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1_000)"], {
          stdio: "ignore",
        });
        authenticationProcess = child;
        await once(child, "spawn");
        authenticationStarted.resolve(undefined);
        return {
          cancel,
          challenge: {
            kind: "device-code" as const,
            userCode: "OPEN-STEER",
            verificationUrl: "https://example.test/device",
          },
          result: once(child, "exit").then(
            () => ({ detail: "Sign-in stopped", status: "failed" }) as const,
          ),
          status: "pending" as const,
        };
      },
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/test/engine",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    let inspected = false;
    vi.spyOn(registry, "driverInstallation").mockImplementation(async () => {
      const updated = inspected;
      inspected = true;
      return {
        descriptor: {
          latestVersion: "2.0.0",
          scope: "all",
          update: updated ? "current" : "available",
          version: updated ? "2.0.0" : "1.0.0",
        },
        plan: {
          args: [
            "-e",
            "const pid = Number(process.argv[1]); try { process.kill(pid, 0); process.exit(2); } catch {}",
            String(authenticationProcess?.pid),
          ],
          environment: {},
          executable: process.execPath,
          serializationKey: "test:timed-out-auth-update",
        },
      };
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    const harness = { ...execute.context.harness, id: execute.context.harnessInstanceId };
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    await reconcile(registry, execute);

    try {
      await runtime.handleHarnessAuthentication({
        action: "start",
        harness,
        methodId: "device-code",
      });
      await authenticationStarted.promise;
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { status: "pending" } });
      });
      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 15 * 60_000 + 1);

      const firstUpdate = runtime.handleCommand(updateCommand(environmentId, driverKind), sink);
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(firstUpdate).resolves.toMatchObject({
        error: {
          code: "conflict",
          message: "Opensteer couldn't stop the sign-in in progress; try again",
          retryable: true,
        },
        status: "rejected",
      });
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({
        error: { code: "conflict", retryable: true },
        status: "rejected",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(authenticationProcess?.exitCode ?? authenticationProcess?.signalCode).toBeNull();

      vi.useRealTimers();
      allowShutdown.resolve(undefined);
      const child = authenticationProcess;
      if (!child) throw new Error("Authentication process did not start");
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { status: "not-started" } });
      });

      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-installation" &&
            message.installation.update === "succeeded",
        ),
      );
    } finally {
      vi.useRealTimers();
      allowShutdown.resolve(undefined);
      await cancel().catch(() => undefined);
      await runtime.close();
    }
  });

  it("does not replay updating when its initial advertisement was refused", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-admission-status-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    vi.spyOn(registry, "driverInstallation").mockResolvedValue({
      descriptor: {
        latestVersion: "2.0.0",
        scope: "all",
        update: "available",
        version: "1.0.0",
      },
      plan: {
        args: ["-e", ""],
        environment: {},
        executable: process.execPath,
        serializationKey: "test:admission-status",
      },
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const disconnectedSink: RunnerMessageSink = {
      send: async () => {
        throw new Error("connection lost");
      },
    };
    const reconnected: RunnerOperationalReport[] = [];

    try {
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), disconnectedSink),
      ).resolves.toMatchObject({ error: { code: "internal" }, status: "rejected" });
      await runtime.connectionLost(disconnectedSink);
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        { send: async (message) => void reconnected.push(message) },
      );
      expect(
        reconnected.flatMap((message) =>
          message.type === "runner.harness-installation" ? [message.installation.update] : [],
        ),
      ).toEqual(["available"]);
    } finally {
      await runtime.close();
    }
  });

  it("replays a failed installed-engine update after reconnect", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-failure-replay-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    vi.spyOn(registry, "driverInstallation").mockResolvedValue({
      descriptor: {
        latestVersion: "2.0.0",
        scope: "all",
        update: "available",
        version: "1.0.0",
      },
      plan: {
        args: ["-e", "process.exit(7)"],
        environment: {},
        executable: process.execPath,
        serializationKey: "test:failure-replay",
      },
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const failureAttempted = deferred<void>();
    const disconnectedSink: RunnerMessageSink = {
      send: async (message) => {
        if (
          message.type === "runner.harness-installation" &&
          message.installation.update === "failed"
        ) {
          failureAttempted.resolve(undefined);
          throw new Error("connection lost");
        }
      },
    };
    const reconnected: RunnerOperationalReport[] = [];

    try {
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), disconnectedSink),
      ).resolves.toEqual({ status: "accepted" });
      await failureAttempted.promise;
      await runtime.connectionLost(disconnectedSink);
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        { send: async (message) => void reconnected.push(message) },
      );
      expect(reconnected).toContainEqual(
        expect.objectContaining({
          installation: expect.objectContaining({ update: "failed" }),
          type: "runner.harness-installation",
        }),
      );
    } finally {
      await runtime.close();
    }
  });

  // A descendant an exiting updater leaves behind ends with it under the supervisor,
  // so only an updater that outlives its deadline can hold maintenance.
  it("releases updater maintenance from an updater that outlives its deadline", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-update-deadline-"));
    const pidFile = join(root, "updater.pid");
    const driverKind = HarnessIdSchema.parse("installed-update-deadline-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const descriptor = {
      latestVersion: "2.0.0",
      scope: "all" as const,
      update: "available" as const,
      version: "1.0.0",
    };
    vi.spyOn(registry, "driverInstallation")
      .mockResolvedValueOnce({
        descriptor,
        plan: {
          args: [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1 << 30);",
            pidFile,
          ],
          environment: {},
          executable: process.execPath,
          serializationKey: "test:update-deadline",
        },
      })
      .mockResolvedValue({
        descriptor,
        plan: {
          args: ["-e", ""],
          environment: {},
          executable: process.execPath,
          serializationKey: "test:update-deadline",
        },
      });
    const invalidateDriver = vi.spyOn(registry, "invalidateDriver");
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const statuses = () =>
      messages.flatMap((message) =>
        message.type === "runner.harness-installation" ? [message.installation] : [],
      );
    let updaterPid: number | undefined;
    let updaterEnded = false;

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
      updaterPid = await vi.waitFor(
        async () => {
          const pid = Number(await readFile(pidFile, "utf8"));
          if (!Number.isInteger(pid) || pid <= 0) throw new Error("The updater never started");
          return pid;
        },
        { timeout: 2_000 },
      );

      expect(() => process.kill(updaterPid!, 0)).not.toThrow();
      expect(statuses().map(({ update }) => update)).toEqual(["updating"]);
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toMatchObject({ error: { code: "conflict" }, status: "rejected" });

      vi.advanceTimersByTime(15 * 60_000);
      await vi.waitFor(
        () =>
          expect(statuses(), "The updater did not publish its terminal status").toContainEqual(
            expect.objectContaining({
              detail: "The update didn't finish in time.",
              update: "failed",
              version: "1.0.0",
            }),
          ),
        { timeout: 2_000 },
      );
      await vi.waitFor(
        () =>
          expect(
            () => process.kill(updaterPid!, 0),
            "The updater descendant survived cleanup",
          ).toThrow(expect.objectContaining({ code: "ESRCH" })),
        { timeout: 2_000 },
      );
      updaterEnded = true;
      expect(invalidateDriver).toHaveBeenCalledWith(driverKind);
      await vi.waitFor(
        async () =>
          expect(
            await runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
            "The updater did not release engine maintenance",
          ).toEqual({ status: "accepted" }),
        { timeout: 2_000 },
      );
      vi.useRealTimers();
      await vi.waitFor(
        () =>
          expect(
            statuses().map(({ update }) => update),
            "A new updater did not finish after maintenance was released",
          ).toEqual(["updating", "failed", "updating", "failed"]),
        { timeout: 2_000 },
      );
      // The second installer exits zero without replacing the CLI.
      expect(statuses().at(-1)?.detail).toContain("still at 1.0.0");
    } finally {
      vi.useRealTimers();
      if (updaterPid !== undefined && !updaterEnded) {
        try {
          process.kill(updaterPid, "SIGKILL");
        } catch {
          // Already ended by the Runner.
        }
      }
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("replays successful update status and catalog invalidation after reconnect", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-success-replay-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/test/engine",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const initial = {
      descriptor: {
        latestVersion: "2.0.0",
        scope: "all" as const,
        update: "available" as const,
        version: "1.0.0",
      },
      plan: {
        args: ["-e", ""],
        environment: {},
        executable: process.execPath,
        serializationKey: "test:success-replay",
      },
    };
    const current = {
      descriptor: { ...initial.descriptor, update: "current" as const, version: "2.0.0" },
      plan: initial.plan,
    };
    vi.spyOn(registry, "driverInstallation")
      .mockResolvedValueOnce(initial)
      .mockResolvedValue(current);
    const invalidateDriver = vi.spyOn(registry, "invalidateDriver");
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, driverKind);
    await reconcile(registry, execute);
    const successAttempted = deferred<void>();
    const disconnectedSink: RunnerMessageSink = {
      send: async (message) => {
        if (
          message.type === "runner.harness-installation" &&
          message.installation.update === "updating"
        )
          return;
        if (
          message.type === "runner.harness-installation" &&
          message.installation.update === "succeeded"
        )
          successAttempted.resolve(undefined);
        throw new Error("connection lost");
      },
    };
    const reconnected: RunnerOperationalReport[] = [];

    try {
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), disconnectedSink),
      ).resolves.toEqual({ status: "accepted" });
      await successAttempted.promise;
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      await runtime.connectionLost(disconnectedSink);
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        { send: async (message) => void reconnected.push(message) },
      );
      expect(invalidateDriver).toHaveBeenCalledWith(driverKind);
      await waitUntil(() =>
        reconnected.some((report) => report.type === "runner.harness-catalog-invalidated"),
      );
      expect(reconnected).toContainEqual(
        expect.objectContaining({
          installation: expect.objectContaining({ update: "succeeded" }),
          type: "runner.harness-installation",
        }),
      );
      expect(reconnected).toContainEqual({
        harnessInstanceId: execute.context.harnessInstanceId,
        type: "runner.harness-catalog-invalidated",
      });
    } finally {
      await runtime.close();
    }
  });

  it("publishes shared updating and terminal status for a supervised update", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-update-"));
    const executable = join(root, "test-engine");
    await writeFile(
      executable,
      '#!/bin/sh\nfile="$0.version"\nif [ "$1" = "--version" ]; then echo "1.0.$(cat "$file" 2>/dev/null || echo 0)"; exit 0; fi\necho $(($(cat "$file" 2>/dev/null || echo 0)+1)) > "$file"\n',
      { mode: 0o755 },
    );
    const driverKind = HarnessIdSchema.parse("installed-update-status-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => executable,
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          native: { executableBasename: "test-engine", updateArgs: ["update"] },
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const updateId = createId("command");
    try {
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: updateId,
            correlationId: CorrelationIdSchema.parse(updateId),
            driverKind,
            environmentId,
            type: "harness.update",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-installation" &&
            message.installation.update === "succeeded",
        ),
      );
      expect(
        messages.flatMap((message) =>
          message.type === "runner.harness-installation" ? [message.installation.update] : [],
        ),
      ).toEqual(["updating", "succeeded", "unknown"]);
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(
        () =>
          messages.filter(
            (message) =>
              message.type === "runner.harness-installation" &&
              message.installation.update === "succeeded",
          ).length === 2,
      );
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("replaces a successful update status with a later installation inspection", async () => {
    const driverKind = HarnessIdSchema.parse("installed-update-refresh-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => "/bin/true",
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const initial = {
      descriptor: {
        latestVersion: "2.0.0",
        scope: "all" as const,
        update: "available" as const,
        version: "1.0.0",
      },
      plan: {
        args: ["-e", ""] as const,
        environment: {},
        executable: process.execPath,
        serializationKey: "test:update-refresh",
      },
    };
    const current = {
      descriptor: { ...initial.descriptor, update: "current" as const, version: "2.0.0" },
      plan: initial.plan,
    };
    const newer = {
      descriptor: {
        ...current.descriptor,
        latestVersion: "3.0.0",
        update: "available" as const,
      },
      plan: initial.plan,
    };
    vi.spyOn(registry, "driverInstallation")
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(current)
      .mockResolvedValue(newer);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const currentAdvertised = deferred<void>();
    const newerAdvertised = deferred<void>();
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
        if (message.type !== "runner.harness-installation") return;
        if (message.installation.update === "current") currentAdvertised.resolve(undefined);
        if (message.installation.latestVersion === "3.0.0") newerAdvertised.resolve(undefined);
      },
    };

    try {
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        sink,
      );
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), sink),
      ).resolves.toEqual({ status: "accepted" });
      await currentAdvertised.promise;
      await runtime.harnessDrivers();
      await newerAdvertised.promise;
      await expect(runtime.harnessDrivers()).resolves.toMatchObject([
        {
          driverKind,
          installation: { latestVersion: "3.0.0", update: "available" },
        },
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("installs a missing engine in place, publishes status transitions, and notifies engine listeners", async () => {
    const driverKind = HarnessIdSchema.parse("install-in-place-test");
    const driver = catalogDriver(driverKind);
    const root = await mkdtemp(join(tmpdir(), "opensteer-install-success-"));
    const markerPath = join(root, "installed-cli");
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "runtime-check" },
      {
        create: () => driver,
        install: () => ({
          descriptor: { manualCommand: "install-test", status: "available" },
          plan: {
            args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "ok")`],
            environment: {},
            executable: process.execPath,
            manualCommand: "install-test",
            serializationKey: "test:install-success",
          },
        }),
        locate: () => (existsSync(markerPath) ? markerPath : undefined),
        missing: "CLI not installed",
        scope: "all",
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    vi.spyOn(registry, "driverInstallation").mockImplementation(async () =>
      existsSync(markerPath)
        ? {
            descriptor: {
              scope: "all",
              version: "1.0.0",
              latestVersion: "1.0.0",
              update: "current",
            },
          }
        : undefined,
    );
    const onEnginesChanged = vi.fn();
    runtime.onEnginesChanged(onEnginesChanged);
    const commandId = createId("command");
    try {
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId,
            correlationId: CorrelationIdSchema.parse(commandId),
            driverKind,
            environmentId,
            type: "harness.install",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-install" && message.install.status === "succeeded",
        ),
      );
      expect(registry.canRunDriver(driverKind)).toBe(true);
      expect(
        messages.flatMap((message) =>
          message.type === "runner.harness-install" ? [message.install.status] : [],
        ),
      ).toEqual(["installing", "succeeded"]);
      expect(onEnginesChanged).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("discovers an externally installed CLI placed into a known install directory without restarting", async () => {
    const driverKind = HarnessIdSchema.parse("fx");
    const driver = catalogDriver(driverKind);
    const root = await mkdtemp(join(tmpdir(), "opensteer-external-install-"));
    const previousHome = process.env.HOME;
    const previousPath = process.env.PATH;
    process.env.HOME = root;
    process.env.PATH = "/usr/bin:/bin";
    const fxBinDir = join(root, ".fx", "bin");
    const fxBin = join(fxBinDir, "fx");
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "runtime-check" },
      {
        create: () => driver,
        locate: () => {
          const dirs = (process.env.PATH ?? "").split(":");
          return dirs.includes(fxBinDir) && existsSync(fxBin) ? fxBin : undefined;
        },
        missing: "fx CLI is not installed",
        scope: "all",
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const onEnginesChanged = vi.fn();
    runtime.onEnginesChanged(onEnginesChanged);
    try {
      expect(registry.canRunDriver(driverKind)).toBe(false);
      expect(await runtime.recheckExternalDriverAvailability()).toBe(false);
      expect(onEnginesChanged).not.toHaveBeenCalled();

      // Simulate external `curl | sh` installation creating ~/.fx/bin/fx after Runner start.
      await mkdir(fxBinDir, { recursive: true });
      await writeFile(fxBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });

      expect(await runtime.recheckExternalDriverAvailability()).toBe(true);
      expect(registry.canRunDriver(driverKind)).toBe(true);
      expect(onEnginesChanged).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reports failure when the installer exits 0 without placing a locatable CLI", async () => {
    const driverKind = HarnessIdSchema.parse("install-missing-after-exit-test");
    const driver = catalogDriver(driverKind);
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "runtime-check" },
      {
        create: () => driver,
        install: () => ({
          descriptor: { manualCommand: "install-noop", status: "available" },
          plan: {
            args: ["-e", "process.exit(0)"],
            environment: {},
            executable: process.execPath,
            manualCommand: "install-noop",
            serializationKey: "test:install-missing-after-exit",
          },
        }),
        locate: () => undefined,
        missing: "CLI not installed",
        scope: "all",
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const onEnginesChanged = vi.fn();
    runtime.onEnginesChanged(onEnginesChanged);
    const commandId = createId("command");
    try {
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId,
            correlationId: CorrelationIdSchema.parse(commandId),
            driverKind,
            environmentId,
            type: "harness.install",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-install" && message.install.status === "failed",
        ),
      );
      const failedReport = messages.find(
        (message) =>
          message.type === "runner.harness-install" && message.install.status === "failed",
      );
      expect(
        failedReport?.type === "runner.harness-install" && failedReport.install.detail,
      ).toContain("could not find the CLI on PATH");
      expect(onEnginesChanged).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it("reports failed engine installation without leaking raw output and rejects manual-only engines", async () => {
    const failingKind = HarnessIdSchema.parse("install-fail-test");
    const manualKind = HarnessIdSchema.parse("install-manual-test");
    const registry = new HarnessRegistry();
    registry.registerDriver(
      catalogDriver(failingKind),
      { status: "unavailable", reason: "Not installed" },
      {
        create: () => catalogDriver(failingKind),
        install: () => ({
          descriptor: { manualCommand: "install-fail", status: "available" },
          plan: {
            args: ["-e", "console.error('RAW_SECRET_STDERR'); process.exit(1)"],
            environment: {},
            executable: process.execPath,
            manualCommand: "install-fail",
            serializationKey: "test:install-fail",
          },
        }),
        locate: () => undefined,
        missing: "Not installed",
        scope: "all",
      },
    );
    registry.registerDriver(
      catalogDriver(manualKind),
      { status: "unavailable", reason: "Not installed" },
      {
        create: () => catalogDriver(manualKind),
        install: () => ({
          descriptor: { detail: "Install manually.", status: "manual" },
        }),
        locate: () => undefined,
        missing: "Not installed",
        scope: "all",
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const onEnginesChanged = vi.fn();
    runtime.onEnginesChanged(onEnginesChanged);
    try {
      const manualCmd = createId("command");
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: manualCmd,
            correlationId: CorrelationIdSchema.parse(manualCmd),
            driverKind: manualKind,
            environmentId,
            type: "harness.install",
          }),
          sink,
        ),
      ).resolves.toMatchObject({
        error: { code: "conflict", message: "Install manually." },
        status: "rejected",
      });

      const failCmd = createId("command");
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: failCmd,
            correlationId: CorrelationIdSchema.parse(failCmd),
            driverKind: failingKind,
            environmentId,
            type: "harness.install",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-install" && message.install.status === "failed",
        ),
      );
      const failedReport = messages.find(
        (message) =>
          message.type === "runner.harness-install" && message.install.status === "failed",
      );
      expect(
        failedReport?.type === "runner.harness-install" && failedReport.install.detail,
      ).not.toContain("RAW_SECRET_STDERR");
      expect(onEnginesChanged).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it("explains when an automatic engine installer fails because curl is missing", async () => {
    const driverKind = HarnessIdSchema.parse("install-missing-curl-test");
    const registry = new HarnessRegistry();
    registry.registerDriver(
      catalogDriver(driverKind),
      { status: "unavailable", reason: "Not installed" },
      {
        create: () => catalogDriver(driverKind),
        install: () => ({
          descriptor: {
            manualCommand: "curl -fsSL https://example.com | bash",
            status: "available",
          },
          plan: {
            args: [
              "-e",
              "console.error('bash: line 1: curl: command not found'); process.exit(127)",
            ],
            environment: {},
            executable: process.execPath,
            manualCommand: "curl -fsSL https://example.com | bash",
            serializationKey: "test:install-missing-curl",
          },
        }),
        locate: () => undefined,
        missing: "Not installed",
        scope: "all",
      },
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const commandId = createId("command");
    try {
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId,
            correlationId: CorrelationIdSchema.parse(commandId),
            driverKind,
            environmentId,
            type: "harness.install",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.harness-install" && message.install.status === "failed",
        ),
      );
      const failedReport = messages.find(
        (message) =>
          message.type === "runner.harness-install" && message.install.status === "failed",
      );
      expect(failedReport?.type === "runner.harness-install" && failedReport.install.detail).toBe(
        "Could not install because curl is not available on this computer.",
      );
    } finally {
      await runtime.close();
    }
  });

  it("gives an ambient and an isolated Run of one driver the same store identity", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-run-provider-state-"));
    const stateRoot = join(temporaryRoot, "private");
    const driver = new FakeHarnessDriver();
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      privateStateDirectory: stateRoot,
      registry,
      workspacePrepare: async () => ({
        agentHomePath: temporaryRoot,
        instructions: undefined,
        path: temporaryRoot,
      }),
    });
    const ambient = executeCommand(environmentId);
    const isolated = isolatedExecuteCommand(executeCommand(environmentId));
    const sink: RunnerMessageSink = { send: async () => undefined };

    try {
      await reconcile(registry, ambient, isolated);
      await runtime.handleCommand(ambient, sink);
      await waitUntil(() => driver.contexts.length === 1);
      await runtime.handleCommand(isolated, sink);
      await waitUntil(() => driver.contexts.length === 2);

      const [ambientContext, isolatedContext] = driver.contexts;
      expect(ambientContext?.providerState).toMatchObject({
        kind: "ambient",
        privateStateRoot: dirname(stateRoot),
        providerHomeDirectory: undefined,
      });
      expect(isolatedContext?.providerState).toMatchObject({
        kind: "isolated",
        providerHomeDirectory: join(
          stateRoot,
          "harness-profiles",
          isolated.context.harnessInstanceId,
          "provider-home",
        ),
      });
      // The Run and an inspection of the same profile resolve one identity, and
      // both state kinds land on the one store their driver shares.
      for (const command of [ambient, isolated]) {
        const { providerState } = await prepareHarnessProviderState(
          { ...command.context.harness, id: command.context.harnessInstanceId },
          {
            environment: {},
            privateStateRoot: dirname(stateRoot),
            stateDirectory: stateRoot,
            storeScope: driver.providerStoreScope,
          },
        );
        expect(providerState.continuationKey).toMatch(/^test-driver:store:[^:]+$/u);
        expect(
          driver.contexts.find(
            (context) => context.harnessInstanceId === command.context.harnessInstanceId,
          )?.providerState.continuationKey,
        ).toBe(providerState.continuationKey);
      }
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("runs the next Run of a Thread on the profile it is bound to, not the last one", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-profile-switch-"));
    const stateRoot = join(temporaryRoot, "private");
    const driver = new FakeHarnessDriver();
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      privateStateDirectory: stateRoot,
      registry,
      workspacePrepare: async () => ({
        agentHomePath: temporaryRoot,
        instructions: undefined,
        path: temporaryRoot,
      }),
    });
    const first = isolatedExecuteCommand(executeCommand(environmentId));
    // The same Thread, bound to a second profile of the same driver, resuming
    // the native conversation the first profile left in the shared store.
    const second = RunnerCommandSchema.parse({
      ...first,
      commandId: createId("command"),
      context: {
        ...first.context,
        bindingGeneration: first.context.bindingGeneration + 1,
        harnessInstanceId: createId("harnessInstance"),
        providerSessionId: createId("providerSession"),
        providerSessionReference: "fake-provider-session",
        runId: createId("run"),
      },
    }) as Extract<RunnerCommand, { readonly type: "run.execute" }>;
    const sink: RunnerMessageSink = { send: async () => undefined };

    try {
      await reconcile(registry, first, second);
      await runtime.handleCommand(first, sink);
      await waitUntil(() => driver.contexts.length === 1);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      await runtime.handleCommand(second, sink);
      await waitUntil(() => driver.contexts.length === 2);

      const [firstContext, secondContext] = driver.contexts;
      expect(firstContext?.harnessInstanceId).toBe(first.context.harnessInstanceId);
      expect(secondContext?.harnessInstanceId).toBe(second.context.harnessInstanceId);
      // A second Run never reuses the first profile's provider process: it opens
      // one under its own credentials and resumes through the shared store.
      expect(secondContext?.providerState.providerHomeDirectory).not.toBe(
        firstContext?.providerState.providerHomeDirectory,
      );
      expect(secondContext?.providerState.continuationKey).toBe(
        firstContext?.providerState.continuationKey,
      );
      expect(driver.resumedReferences).toEqual(["fake-provider-session"]);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it.each(["immediate", "interactive"] as const)(
    "retains %s sign-in evidence on reconnect without invalidating a fresh catalog",
    async (kind) => {
      const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-sign-in-reconnect-"));
      const driverKind = HarnessIdSchema.parse("sign-in-reconnect-test");
      const account = harnessDefinition(driverKind, "Account", 1);
      const result = deferred<{ status: "ready" } | { status: "failed"; detail: string }>();
      const connection = new AbortController();
      const cancelled = vi.fn(() => result.resolve({ status: "failed", detail: "Driver stopped" }));
      const registry = new HarnessRegistry();
      registry.registerDriver({
        ...catalogDriver(driverKind),
        authenticate: async ({ signal }) => {
          if (kind === "immediate") return { status: "ready" };
          signal.addEventListener("abort", cancelled, { once: true });
          return {
            status: "pending",
            cancel: async () => undefined,
            challenge: {
              kind: "device-code",
              userCode: "TEST-ONLY",
              verificationUrl: "https://example.test/device",
            },
            result: result.promise,
          };
        },
      });
      const runtime = configuredRuntime({
        environmentId: createId("environment"),
        registry,
        privateStateDirectory: join(temporaryRoot, "private"),
      });
      const messages: RunnerOperationalReport[] = [];
      try {
        const start = await runtime.handleHarnessAuthentication(
          {
            action: "start",
            harness: account,
            methodId: "device-code",
            connectionSlot: "primary",
          },
          connection.signal,
        );
        expect(start.state.status).toBe(kind === "interactive" ? "pending" : "ready");
        if (kind === "interactive")
          expect(runtime.signInAgeMs(account.id, driverKind)).toBeUndefined();
        connection.abort(new Error("Host disconnected during sign-in"));
        expect(cancelled).not.toHaveBeenCalled();
        result.resolve({ status: "ready" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        await runtime.attach(
          {
            ...testConnectionFence,
            leaseMs: 60_000,
            results: [],
            type: "host.executions.attached",
          },
          { send: async (message) => void messages.push(message) },
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          messages.filter((message) => message.type === "runner.harness-catalog-invalidated"),
        ).toEqual([]);
        expect(runtime.signInAgeMs(account.id, driverKind)).toBeGreaterThanOrEqual(0);
        expect(runtime.signInAgeMs(createId("harnessInstance"), driverKind)).toBeUndefined();
        expect(runtime.signInAgeMs(account.id, HarnessIdSchema.parse("other"))).toBeUndefined();
        await runtime.handleHarnessAuthentication({
          action: "cancel",
          driverKind,
          harnessInstanceId: account.id,
        });
        expect(runtime.signInAgeMs(account.id, driverKind)).toBeUndefined();
      } finally {
        await runtime.close();
        await rm(temporaryRoot, { force: true, recursive: true });
      }
    },
  );

  it("bounds a sign-in attempt, restarts a completed one, and forgets a cancelled one", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-lifetime-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-lifetime-test");
    const cancel = vi.fn(async () => undefined);
    let starts = 0;
    let outcome: "pending" | "ready" = "pending";
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => {
        starts += 1;
        if (outcome === "ready") return { status: "ready" };
        return {
          cancel,
          challenge: {
            kind: "device-code",
            userCode: "OPEN-STEER",
            verificationUrl: "https://example.test/device",
          },
          result: new Promise<never>(() => undefined),
          status: "pending",
        };
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Lifetime", 1);
    const start = { action: "start" as const, harness, methodId: "device-code" };

    vi.useFakeTimers();
    try {
      await expect(runtime.handleHarnessAuthentication(start)).resolves.toMatchObject({
        state: { status: "pending" },
      });
      await runtime.handleHarnessAuthentication(start);
      await vi.waitFor(() => expect(starts).toBe(1));

      // An attempt that outlived the Host's bounded lifetime is not replayed.
      vi.setSystemTime(Date.now() + 15 * 60_000 + 1);
      await expect(runtime.handleHarnessAuthentication(start)).resolves.toMatchObject({
        state: { status: "pending" },
      });
      await vi.waitFor(() => expect(starts).toBe(2));
      expect(cancel).toHaveBeenCalledTimes(1);

      // Cancelling deletes the entry rather than leaving it to be replayed.
      await expect(
        runtime.handleHarnessAuthentication({
          action: "cancel",
          driverKind,
          harnessInstanceId: harness.id,
        }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      expect(cancel).toHaveBeenCalledTimes(2);
      await expect(
        runtime.handleHarnessAuthentication({
          action: "read",
          driverKind,
          harnessInstanceId: harness.id,
        }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });

      // Re-authenticating a connected profile runs the provider's setup again.
      outcome = "ready";
      await expect(runtime.handleHarnessAuthentication(start)).resolves.toMatchObject({
        state: { status: "ready" },
      });
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { status: "ready" } });
      });
      await expect(runtime.handleHarnessAuthentication(start)).resolves.toMatchObject({
        state: { status: "ready" },
      });
      await vi.waitFor(() => expect(starts).toBe(4));
    } finally {
      vi.useRealTimers();
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("returns immediately while sign-in cancellation is in progress and retries after it fails", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-retry-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-cancel-retry-test");
    let authenticationProcess: ReturnType<typeof spawn> | undefined;
    let rejectFirstCancel!: () => void;
    const firstCancelMayFail = new Promise<void>((_, reject) => {
      rejectFirstCancel = () => reject(new Error("provider cancellation failed"));
    });
    const cancel = vi.fn(async () => {
      if (cancel.mock.calls.length === 1) return await firstCancelMayFail;
      const child = authenticationProcess;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await once(child, "exit");
    });
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1_000)"], {
          stdio: "ignore",
        });
        authenticationProcess = child;
        await once(child, "spawn");
        return {
          cancel,
          challenge: {
            kind: "device-code",
            userCode: "OPEN-STEER",
            verificationUrl: "https://example.test/device",
          },
          result: once(child, "exit").then(
            () => ({ detail: "Sign-in stopped", status: "failed" }) as const,
          ),
          status: "pending",
        };
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Cancellation retry", 1);
    const cancellation = {
      action: "cancel" as const,
      driverKind,
      harnessInstanceId: harness.id,
    };

    try {
      await runtime.handleHarnessAuthentication({
        action: "start",
        harness,
        methodId: "device-code",
      });
      await vi.waitFor(() => expect(authenticationProcess?.pid).toBeTypeOf("number"));

      const first = runtime.handleHarnessAuthentication(cancellation);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      await expect(runtime.handleHarnessAuthentication(cancellation)).rejects.toMatchObject({
        code: "conflict",
        message: "Opensteer is still stopping the sign-in; try again",
        retryable: true,
      });

      rejectFirstCancel();
      await expect(first).rejects.toThrow("provider cancellation failed");
      await expect(runtime.handleHarnessAuthentication(cancellation)).resolves.toMatchObject({
        state: { status: "not-started" },
      });
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(authenticationProcess?.exitCode ?? authenticationProcess?.signalCode).not.toBeNull();
    } finally {
      rejectFirstCancel();
      const child = authenticationProcess;
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await once(child, "exit");
      }
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it.each([false, true])("waits briefly for a sign-in challenge (slow: %s)", async (slow) => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-wait-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-wait-test");
    const startup = deferred<HarnessAuthenticationStart>();
    let entered = false;
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => {
        entered = true;
        return startup.promise;
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Deferred sign-in", 1);
    const pending = {
      cancel: async () => undefined,
      challenge: {
        kind: "device-code" as const,
        userCode: "SIGN-IN",
        verificationUrl: "https://example.test/device",
      },
      result: new Promise<never>(() => undefined),
      status: "pending" as const,
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let answered = false;
      const response = runtime
        .handleHarnessAuthentication({ action: "start", harness, methodId: "device-code" })
        .then((value) => {
          answered = true;
          return value;
        });
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(answered).toBe(false);
      if (slow) {
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(response).resolves.toMatchObject({ state: { status: "not-started" } });
      }
      startup.resolve(pending);
      if (!slow) {
        await expect(response).resolves.toMatchObject({
          state: { challenge: pending.challenge, status: "pending" },
        });
        expect(vi.getTimerCount()).toBe(0);
      }
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { challenge: pending.challenge, status: "pending" } });
      });
    } finally {
      startup.resolve({ status: "ready" });
      vi.useRealTimers();
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("returns a failed sign-in startup in the start answer", async () => {
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-start-failure-test");
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => {
        throw new Error("Provider startup failed");
      },
    });
    const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
    try {
      await expect(
        runtime.handleHarnessAuthentication({
          action: "start",
          harness: harnessDefinition(driverKind, "Failed sign-in", 1),
          methodId: "device-code",
        }),
      ).resolves.toMatchObject({
        state: { detail: "Provider startup failed", status: "failed" },
      });
    } finally {
      await runtime.close();
    }
  });

  it.each(["unchanged", "revision", "removed", "pending-signin", "immediate-signin", "logout"])(
    "keeps unrelated warm engines through account changes (%s)",
    async (change) => {
      const registry = new HarnessRegistry();
      const environmentId = createId("environment");
      const sessions: FakeHarnessSession[] = [];
      const driver = new FakeHarnessDriver("warm-accounts-test", () => {
        const session = Object.assign(new FakeHarnessSession(), {
          releaseForReuse: async () => true,
        });
        sessions.push(session);
        vi.spyOn(session, "stop");
        return session;
      });
      const signedIn = deferred<{ status: "ready" }>();
      const recycled: string[] = [];
      registry.registerDriver({
        ...catalogDriver(driver.kind),
        create: async (context) => ({
          ...(await driver.create(context)),
          capabilities: { ...driver.capabilities, warmReuse: true },
          recycle: () => void recycled.push(context.instanceId),
        }),
        authenticate: async () =>
          change === "immediate-signin"
            ? { status: "ready" }
            : {
                cancel: async () => undefined,
                challenge: {
                  kind: "device-code",
                  userCode: "WARM",
                  verificationUrl: "https://example.test/device",
                },
                result: signedIn.promise,
                status: "pending",
              },
        logout: async () => undefined,
      });
      const containment = new ExecutionContainment({
        bootId: "warm-accounts-test",
        dataDirectory: testPrivateStateRoot,
        listProcesses: async () => [],
      });
      vi.spyOn(containment, "liveRoots").mockResolvedValue(1);
      const put = vi.spyOn(WarmEnginePool.prototype, "put");
      const runtime = configuredRuntime({ environmentId, registry, containment });
      const first = executeCommand(environmentId, driver.kind);
      const second = executeCommand(environmentId, driver.kind);
      const definitions = [first, second].map(({ context }) => ({
        ...context.harness,
        id: context.harnessInstanceId,
      }));
      const account = definitions[0]!;
      try {
        await runtime.reconcileHarnesses(definitions);
        await runtime.handleCommand(first, { send: async () => undefined });
        await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
        await runtime.handleCommand(second, { send: async () => undefined });
        await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
        expect(sessions).toHaveLength(2);
        if (change.endsWith("signin")) {
          await runtime.handleHarnessAuthentication({
            action: "start",
            harness: account,
            methodId: "device-code",
          });
          if (change === "pending-signin") {
            expect(sessions[0]!.stop).not.toHaveBeenCalled();
            signedIn.resolve({ status: "ready" });
          }
          await vi.waitFor(() => expect(sessions[0]!.stop).toHaveBeenCalledTimes(1));
          // A new sign-in serves no session from an engine process started before it.
          expect(recycled).toEqual([account.id]);
        } else if (change === "logout") {
          await runtime.handleHarnessAuthentication({ action: "logout", harness: account });
          expect(sessions[0]!.stop).toHaveBeenCalledTimes(1);
        } else {
          await runtime.reconcileHarnesses(
            change === "removed"
              ? definitions.slice(1)
              : definitions.map((definition) =>
                  definition.id === account.id && change === "revision"
                    ? { ...definition, runtimeRevision: 2 }
                    : definition,
                ),
          );
          expect(sessions[0]!.stop).toHaveBeenCalledTimes(change === "unchanged" ? 0 : 1);
        }
        expect(sessions[1]!.stop).not.toHaveBeenCalled();
        if (!change.endsWith("signin")) expect(recycled).toEqual([]);
      } finally {
        signedIn.resolve({ status: "ready" });
        await runtime.close();
        put.mockRestore();
      }
    },
  );

  it("starts a task's next message with the MCP servers chosen since, and ends nothing before it", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const sessions: FakeHarnessSession[] = [];
    const driver = new FakeHarnessDriver("mcp-servers-test", () => {
      const session = Object.assign(new FakeHarnessSession(), {
        releaseForReuse: async () => true,
      });
      vi.spyOn(session, "stop");
      sessions.push(session);
      return session;
    });
    const recycled = vi.fn();
    const signedIn = deferred<{ status: "ready" }>();
    const listed = deferred<void>();
    const list = vi.fn(async (_context: unknown, off: readonly string[]) => {
      await listed.promise;
      return ["natural", "github"].map((name) => ({
        name,
        status: off.includes(name) ? ("off" as const) : ("on" as const),
        title: name,
      }));
    });
    registry.registerDriver({
      ...catalogDriver(driver.kind),
      create: async (context) => ({
        ...(await driver.create(context)),
        capabilities: { ...driver.capabilities, warmReuse: true },
        recycle: recycled,
      }),
      mcpServers: {
        stateKinds: ["ambient", "isolated"],
        list,
        signIn: async (_context, name) => ({
          cancel: async () => undefined,
          challenge: {
            authorizationUrl: `https://service.example/authorize?server=${name}`,
            inputPrompt: "Paste the address",
            kind: "browser-code",
          },
          result: signedIn.promise,
          status: "pending",
        }),
      },
    });
    const containment = new ExecutionContainment({
      bootId: "mcp-servers-test",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    vi.spyOn(containment, "liveRoots").mockResolvedValue(1);
    const put = vi.spyOn(WarmEnginePool.prototype, "put");
    const runtime = configuredRuntime({ environmentId, registry, containment });
    const accountSignedIn = vi.fn();
    runtime.subscribeHarnessSignIn(accountSignedIn);
    const first = executeCommand(environmentId, driver.kind);
    const harness = { ...first.context.harness, id: first.context.harnessInstanceId };
    let messages = 0;
    const message = async () => {
      messages += 1;
      const next = executeCommand(environmentId, driver.kind);
      await runtime.handleCommand(
        {
          ...next,
          context: {
            ...first.context,
            ...(messages > 1 ? { providerSessionReference: "fake-provider-session" } : {}),
            runId: next.context.runId,
          },
        },
        { send: async () => undefined },
      );
      await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(messages));
    };
    const read = {
      action: "read",
      driverKind: driver.kind,
      harnessInstanceId: harness.id,
    } as const;
    try {
      await runtime.reconcileHarnesses([harness]);
      await message();
      expect(driver.contexts[0]!.mcpServersOff).toBeUndefined();

      // Turned off between messages: what the task left running goes on until its next one.
      await runtime.setMcpServer(harness, { enabled: false, name: "natural" });
      expect(sessions[0]!.stop).not.toHaveBeenCalled();
      await message();
      expect(sessions[0]!.stop).toHaveBeenCalledOnce();
      expect(driver.contexts.map(({ mcpServersOff }) => mcpServersOff)).toEqual([
        undefined,
        ["natural"],
      ]);
      await message();
      expect(sessions).toHaveLength(2);

      // Everyone who asks at once gets the one answer, which knows what is off. A choice made
      // meanwhile doesn't wait for it, and whoever asks after it is told of it.
      const both = [runtime.listMcpServers(harness), runtime.listMcpServers(harness)];
      await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
      await runtime.setMcpServer(harness, { enabled: false, name: "github" });
      const later = runtime.listMcpServers(harness);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      listed.resolve();
      expect((await later).map(({ status }) => status)).toEqual(["off", "off"]);
      await runtime.setMcpServer(harness, { enabled: true, name: "github" });
      expect(await Promise.all(both)).toEqual([
        await both[0],
        [
          { name: "natural", status: "off", title: "natural" },
          { name: "github", status: "on", title: "github" },
        ],
      ]);

      const start = { action: "start-mcp-server", harness, mcpServer: "github" } as const;
      expect((await runtime.handleHarnessAuthentication(start)).state).toMatchObject({
        challenge: { authorizationUrl: expect.stringContaining("server=github") },
        status: "pending",
      });
      signedIn.resolve({ status: "ready" });
      await vi.waitFor(async () =>
        expect((await runtime.handleHarnessAuthentication(read)).state.status).toBe("ready"),
      );
      expect(recycled).toHaveBeenCalledOnce();
      expect(sessions[1]!.stop).not.toHaveBeenCalled();
      // The account itself was not signed in to, so nothing about it is read again.
      expect(accountSignedIn).not.toHaveBeenCalled();
      expect(runtime.signInAgeMs(harness.id, driver.kind)).toBeUndefined();
      await message();
      expect(sessions).toHaveLength(3);
      expect(driver.contexts[2]!.mcpServersOff).toEqual(["natural"]);
    } finally {
      signedIn.resolve({ status: "ready" });
      await runtime.close();
      put.mockRestore();
    }
  });

  it("answers for an engine that reports no MCP servers, and forgets an account's choices with it", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const kind = HarnessIdSchema.parse("no-mcp-servers-test");
    registry.registerDriver(catalogDriver(kind));
    const runtime = configuredRuntime({ environmentId, registry });
    const harness = harnessDefinition(kind, "Plain", 1);
    try {
      await expect(runtime.listMcpServers(harness)).rejects.toThrow(
        "Plain does not report its MCP servers",
      );
      await runtime.setMcpServer(harness, { enabled: false, name: "natural" });
      const kept = join(
        harnessProfileDirectory(testPrivateStateRoot, harness.id),
        "mcp-servers.json",
      );
      await expect(stat(kept)).resolves.toBeDefined();
      await runtime.handleHarnessAuthentication({ action: "remove", harness });
      await expect(stat(kept)).rejects.toThrow();
    } finally {
      await runtime.close();
    }
  });

  it.each(["proven", "unknown"] as const)(
    "ends a finished Run's work on Stop, with %s proof",
    async (proof) => {
      const registry = new HarnessRegistry();
      const environmentId = createId("environment");
      const stop = vi.fn(async () => undefined);
      const driver = new FakeHarnessDriver("background-test", (context) => {
        context.onBackgroundWork?.({
          type: "running",
          kind: "command",
          id: "server",
          label: "serve",
        });
        return Object.assign(new FakeHarnessSession(), {
          engineProcess: "shared" as const,
          releaseForReuse: async () => true,
          stop,
        });
      });
      driver.capabilities = { ...driver.capabilities, warmReuse: true };
      registry.registerDriver(driver);
      const containment = new ExecutionContainment({
        bootId: "task-work",
        dataDirectory: testPrivateStateRoot,
        listProcesses: async () => [],
      });
      vi.spyOn(containment, "liveRoots").mockResolvedValue(1);
      const runtime = configuredRuntime({ environmentId, registry, containment });
      runtime.setHostBackgroundWork(true);
      const command = executeCommand(environmentId, driver.kind);
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = { send: async (report) => void messages.push(report) };
      try {
        await reconcile(registry, command);
        await runtime.handleCommand(command, sink);
        await waitUntil(
          () => runtime.activeRunIds().length === 0 && hasEvent(messages, "run.completed"),
        );
        expect(stop).not.toHaveBeenCalled();
        expect(runtime.idleForUpdate()).toBe(false);
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: "runner.background-work",
            items: [{ id: "server", kind: "command", label: "serve" }],
          }),
        );
        if (proof === "unknown")
          vi.spyOn(containment, "terminate").mockImplementation(async (_scope, stopEngine) => {
            await stopEngine?.();
            return "unknown";
          });
        await runtime.stopBackgroundWork(createId("thread"), 1);
        expect(stop).not.toHaveBeenCalled();
        for (let n = 0; n < 2; n++) await runtime.stopBackgroundWork(command.context.threadId, 1);
        expect(stop).toHaveBeenCalledOnce();
        expect(messages.at(-1)).toMatchObject({ type: "runner.background-work", items: [] });
        expect(messages.at(-2)).toMatchObject({
          type: "runner.background-report",
          threadId: command.context.threadId,
          runId: command.context.runId,
          text: expect.stringMatching(
            proof === "proven" ? /^Stopped with the task\.\n- serve$/u : /could not be confirmed/u,
          ),
          wakes: false,
        });
      } finally {
        await runtime.close();
      }
    },
  );

  it("keeps an interrupted healthy shared session after proving that no task process remains", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const held = new HeldHarnessSession();
    const session = Object.assign(held, {
      engineProcess: "shared" as const,
      releaseForReuse: async () => true,
    });
    const interrupt = held.interrupt.bind(held);
    vi.spyOn(held, "interrupt").mockImplementationOnce(async () => {
      held.publish({ type: "run.interrupted", data: { status: "interrupted" } });
      await interrupt();
    });
    const driver = new FakeHarnessDriver("warm-interrupted", () => session);
    driver.capabilities = { ...driver.capabilities, warmReuse: true };
    registry.registerDriver(driver);
    const containment = new ExecutionContainment({
      bootId: "warm-interrupted",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    const runtime = configuredRuntime({ environmentId, registry, containment });
    const command = executeCommand(environmentId, driver.kind);
    const messages: RunnerOperationalReport[] = [];
    try {
      await reconcile(registry, command);
      await runtime.handleCommand(command, { send: async (report) => void messages.push(report) });
      await waitUntil(() => hasEvent(messages, "run.started"));
      // Observe only the post-Run scan. It must see the session already parked,
      // even if scanning the home would take longer than the stop grace.
      let parkedAtScan: readonly string[] | undefined;
      runtime.observeAgentHomeSkills(async () => {
        parkedAtScan = runtime.parkedEngineScopes();
      });
      expect(runtime.stopRunLocally(command.context.runId)).toBe(true);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(parkedAtScan).toContainEqual(expect.stringMatching(/^warm-/u));
      expect(runtime.parkedEngineScopes()).toContainEqual(expect.stringMatching(/^warm-/u));
      expect(driver.context?.signal.aborted).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("starts agents' engines in line, and a person's Run at once and with more of the processor", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const up: (() => void)[] = [];
    // An engine that is still starting until told that it is up.
    class StartingSession extends HeldHarnessSession {
      override async execute(turn: HarnessRunInput): Promise<void> {
        await new Promise<void>((resolve) => up.push(resolve));
        turn.onWorking?.();
        await super.execute(turn);
      }
    }
    const driver = new FakeHarnessDriver("start-line-test", () => new StartingSession());
    registry.registerDriver(driver);
    const containment = new ExecutionContainment({
      bootId: "start-line",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    const wrap = vi.spyOn(containment, "wrap");
    const runtime = configuredRuntime({
      containment,
      enginesStartingAtOnce: 1,
      environmentId,
      registry,
    });
    const messages: RunnerOperationalReport[] = [];
    const { harnessInstanceId } = executeCommand(environmentId, driver.kind).context;
    const send = async (author?: MessageAuthor) => {
      const plain = executeCommand(environmentId, driver.kind);
      const command = RunnerCommandSchema.parse({
        ...plain,
        context: { ...plain.context, harnessInstanceId },
        inputs: [{ ...plain.inputs[0], ...(author ? { author } : {}) }],
      }) as typeof plain;
      await reconcile(registry, command);
      await runtime.handleCommand(command, { send: async (report) => void messages.push(report) });
      return command.context;
    };
    const schedule: MessageAuthor = {
      displayName: "Every morning",
      kind: "trigger",
      occurrenceId: createId("triggerOccurrence"),
      source: "schedule",
      triggerId: createId("trigger"),
    };
    const starting = () => driver.contexts.map(({ threadId }) => threadId);
    try {
      const first = await send(schedule);
      await waitUntil(() => up.length === 1);
      const stopped = await send(schedule);
      const next = await send(schedule);
      const person = await send();
      await waitUntil(() => up.length === 2);
      expect(starting()).toEqual([first.threadId, person.threadId]);
      const asked = ({ bindingGeneration, runId }: typeof person) =>
        wrap.mock.calls.findLast(([scope]) => scope === `${runId}-${bindingGeneration}`)?.[2];
      expect([asked(first), asked(person)]).toEqual([false, true]);
      // What stands in line has prepared nothing yet, so it keeps nobody waiting.
      const prepared = wrap.mock.calls.map(([scope]) => scope.split("-")[0]);
      expect(prepared).not.toContain(stopped.runId.split("-")[0]);

      // A Run stopped while it waits ends then, and the one behind it moves up.
      expect(runtime.stopRunLocally(stopped.runId)).toBe(true);
      await waitUntil(() => !runtime.activeRunIds().includes(stopped.runId));
      up[0]!();
      await waitUntil(() => up.length === 3);
      expect(starting()).toEqual([first.threadId, person.threadId, next.threadId]);
    } finally {
      for (const resolve of up) resolve();
      await runtime.close();
    }
  });

  it("retires shared-engine sessions with unexplained processes or an unusable engine", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const sessions: (FakeHarnessSession & { usable: boolean })[] = [];
    const driver = new FakeHarnessDriver("warm-shared-test", () => {
      const session = Object.assign(new FakeHarnessSession(), {
        engineProcess: "shared" as const,
        releaseForReuse: async () => true,
        usable: true,
      });
      vi.spyOn(session, "stop");
      sessions.push(session);
      return session;
    });
    registry.registerDriver({
      ...catalogDriver(driver.kind),
      create: async (context) => ({
        ...(await driver.create(context)),
        capabilities: { ...driver.capabilities, warmReuse: true },
      }),
    });
    const containment = new ExecutionContainment({
      bootId: "warm-shared-test",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    const liveRoots = vi.spyOn(containment, "liveRoots");
    const put = vi.spyOn(WarmEnginePool.prototype, "put");
    const runtime = configuredRuntime({ environmentId, registry, containment });
    const bound: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        if (message.type === "runner.session-bound") bound.push(message);
      },
    };
    let command = executeCommand(environmentId, driver.kind);
    const run = async () => {
      await runtime.handleCommand(command, sink);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      command = RunnerCommandSchema.parse({
        ...command,
        commandId: createId("command"),
        context: {
          ...command.context,
          bindingGeneration: command.context.bindingGeneration + 1,
          providerSessionReference: "fake-provider-session",
          runId: createId("run"),
        },
      }) as Extract<RunnerCommand, { readonly type: "run.execute" }>;
    };
    try {
      await reconcile(registry, command);
      // Nothing of the Run lives on beside the shared engine: it is kept.
      await run();
      expect(put).toHaveBeenCalledTimes(1);
      const warmScope = liveRoots.mock.calls[0]![0];
      expect(driver.contexts[0]?.commandEnvironment[executionScopeVariable]).toBe(
        containment.scope(warmScope),
      );

      // One live process tree is a command the Run left behind: the engine ends.
      liveRoots.mockResolvedValueOnce(1);
      await run();
      expect(driver.contexts).toHaveLength(1);
      expect(sessions[0]!.stop).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);

      await run();
      expect(driver.contexts).toHaveLength(2);
      expect(put).toHaveBeenCalledTimes(2);
      // Recycled or failed while it waited: the next Run starts cold.
      sessions[1]!.usable = false;
      await run();
      expect(sessions[1]!.stop).toHaveBeenCalledTimes(1);
      expect(driver.contexts).toHaveLength(3);
      expect(bound.map((message) => "engineStart" in message && message.engineStart)).toEqual([
        "cold",
        "warm",
        "cold",
        "cold",
      ]);
    } finally {
      await runtime.close();
      put.mockRestore();
    }
  });

  it.each([true, false])(
    "checks warm reuse after a recoverable provider failure (released: %s)",
    async (released) => {
      const environmentId = createId("environment");
      const registry = new HarnessRegistry();
      const sessions: Pick<HarnessSession, "releaseForReuse" | "stop">[] = [];
      let attempts = 0;
      const driver = new FakeHarnessDriver("warm-failure-test", () => {
        const events = new BoundedEventStream<HarnessEvent>({ maxBytes: 10_000, maxItems: 10 });
        const session = {
          engineProcess: "shared" as const,
          providerSessionReference: "warm-failure-session",
          events,
          execute: async () => {
            publish(events, { type: "run.started", data: { status: "running" } });
            if (++attempts === 1) {
              publish(events, {
                type: "run.failed",
                data: {
                  status: "failed",
                  message: "Provider is temporarily unavailable",
                  code: "provider_unavailable",
                  retryable: true,
                },
              });
            } else {
              publish(events, { type: "run.completed", data: { status: "completed" } });
            }
          },
          releaseForReuse: vi.fn(async () => released),
          interrupt: async () => undefined,
          resolveRequest: async () => undefined,
          stop: vi.fn(async () => events.close()),
        } satisfies HarnessSession;
        sessions.push(session);
        return session;
      });
      registry.registerDriver({
        ...catalogDriver(driver.kind),
        create: async (context) => ({
          ...(await driver.create(context)),
          capabilities: { ...driver.capabilities, warmReuse: true },
        }),
      });
      const runtime = configuredRuntime({ environmentId, registry });
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
      const first = executeCommand(environmentId, driver.kind);
      const second = {
        ...first,
        commandId: createId("command"),
        context: {
          ...first.context,
          runId: createId("run"),
          providerSessionReference: "warm-failure-session",
        },
      };
      try {
        await reconcile(registry, first);
        await expect(runtime.handleCommand(first, sink)).resolves.toEqual({ status: "accepted" });
        await waitUntil(
          () => runtime.activeRunIds().length === 0 && hasEvent(messages, "run.failed"),
        );
        expect(sessions[0]?.releaseForReuse).toHaveBeenCalledTimes(1);
        expect(sessions[0]?.stop).toHaveBeenCalledTimes(released ? 0 : 1);
        await expect(runtime.handleCommand(second, sink)).resolves.toEqual({ status: "accepted" });
        await waitUntil(() => hasEvent(messages, "run.completed"));
        expect(driver.contexts).toHaveLength(released ? 1 : 2);
        expect(
          messages.flatMap((message) =>
            message.type === "runner.session-bound" ? [message.engineStart] : [],
          ),
        ).toEqual(["cold", released ? "warm" : "cold"]);
      } finally {
        await runtime.close();
      }
    },
  );

  it("cancels provider initialization before a sign-in challenge exists", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-startup-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-startup-test");
    let startupSignal: AbortSignal | undefined;
    let starts = 0;
    let finishStartup!: (result: HarnessAuthenticationStart) => void;
    const providerStartup = new Promise<HarnessAuthenticationStart>((resolve) => {
      finishStartup = resolve;
    });
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async (context) => {
        starts += 1;
        startupSignal = context.signal;
        return await providerStartup;
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Cold sign-in", 1);
    const startRequest = { action: "start" as const, harness, methodId: "device-code" };
    const first = runtime.handleHarnessAuthentication(startRequest);
    const duplicate = runtime.handleHarnessAuthentication(startRequest);
    try {
      await expect(first).resolves.toMatchObject({ state: { status: "not-started" } });
      await expect(duplicate).resolves.toMatchObject({ state: { status: "not-started" } });
      await vi.waitFor(() => expect(startupSignal).toBeDefined());
      expect(starts).toBe(1);
      await expect(
        runtime.handleHarnessAuthentication({
          action: "cancel",
          driverKind,
          harnessInstanceId: harness.id,
        }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
      await vi.waitFor(() => expect(startupSignal?.aborted).toBe(true));
      const cancelLateChallenge = vi.fn(async () => undefined);
      finishStartup({
        cancel: cancelLateChallenge,
        challenge: {
          kind: "device-code",
          userCode: "TOO-LATE",
          verificationUrl: "https://example.test/device",
        },
        result: Promise.resolve({ status: "ready" }),
        status: "pending",
      });
      await vi.waitFor(() => expect(cancelLateChallenge).toHaveBeenCalledOnce());
      await expect(
        runtime.handleHarnessAuthentication({
          action: "read",
          driverKind,
          harnessInstanceId: harness.id,
        }),
      ).resolves.toMatchObject({ state: { status: "not-started" } });
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("claims sign-in startup before provider-state preparation can be canceled", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-claim-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-claim-test");
    const authenticate = vi.fn(async () => ({ status: "ready" as const }));
    registry.registerDriver({ ...catalogDriver(driverKind), authenticate });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Canceled while preparing", 1);
    const starting = runtime.handleHarnessAuthentication({
      action: "start",
      harness,
      methodId: "device-code",
    });
    const canceling = runtime.handleHarnessAuthentication({
      action: "cancel",
      driverKind,
      harnessInstanceId: harness.id,
    });
    try {
      await expect(starting).resolves.toMatchObject({ state: { status: "not-started" } });
      await expect(canceling).resolves.toMatchObject({ state: { status: "not-started" } });
      await Promise.resolve();
      expect(authenticate).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("does not publish a late ready result after the Host connection ends", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-disconnect-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-disconnect-test");
    let finishStartup!: (result: HarnessAuthenticationStart) => void;
    const providerStartup = new Promise<HarnessAuthenticationStart>((resolve) => {
      finishStartup = resolve;
    });
    let entered = false;
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => {
        entered = true;
        return providerStartup;
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Disconnected startup", 1);
    const connection = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const starting = runtime.handleHarnessAuthentication(
        { action: "start", harness, methodId: "device-code" },
        connection.signal,
      );
      await vi.waitFor(() => expect(entered).toBe(true));
      connection.abort(new Error("Host connection ended"));
      await expect(starting).resolves.toMatchObject({ state: { status: "not-started" } });
      expect(vi.getTimerCount()).toBe(0);
      finishStartup({ status: "ready" });
      await vi.waitFor(async () => {
        await expect(
          runtime.handleHarnessAuthentication({
            action: "read",
            driverKind,
            harnessInstanceId: harness.id,
          }),
        ).resolves.toMatchObject({ state: { status: "failed" } });
      });
    } finally {
      finishStartup({ status: "ready" });
      vi.useRealTimers();
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("fences a replacement sign-in while the prior method is still canceling", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-authentication-replace-"));
    const registry = new HarnessRegistry();
    const driverKind = HarnessIdSchema.parse("authentication-replace-test");
    let starts = 0;
    let finishPriorCancel!: () => void;
    const priorCanceled = new Promise<void>((resolve) => {
      finishPriorCancel = resolve;
    });
    registry.registerDriver({
      ...catalogDriver(driverKind),
      authenticate: async () => {
        starts += 1;
        return {
          cancel: async () => await priorCanceled,
          challenge: {
            kind: "device-code",
            userCode: "FIRST",
            verificationUrl: "https://example.test/device",
          },
          result: new Promise<never>(() => undefined),
          status: "pending",
        };
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      privateStateDirectory: join(temporaryRoot, "private"),
      registry,
    });
    const harness = harnessDefinition(driverKind, "Replacement", 1);
    try {
      await runtime.handleHarnessAuthentication({ action: "start", harness, methodId: "first" });
      await vi.waitFor(() => expect(starts).toBe(1));
      const replacement = runtime.handleHarnessAuthentication({
        action: "start",
        harness,
        methodId: "second",
      });
      const canceling = runtime.handleHarnessAuthentication({
        action: "cancel",
        driverKind,
        harnessInstanceId: harness.id,
      });
      await expect(replacement).resolves.toMatchObject({ state: { status: "not-started" } });
      finishPriorCancel();
      await expect(canceling).resolves.toMatchObject({ state: { status: "not-started" } });
      await Promise.resolve();
      expect(starts).toBe(1);
    } finally {
      finishPriorCancel();
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("runs a Trigger program on its mounted Workspace without detaching it", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const command = triggerCommand(environmentId);
    let executions = 0;
    const runtime = runtimeWithLeaseGrants({
      agentSkills: testAgentSkills,
      bootId: "boot-trigger-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(testPrivateStateRoot),
      privateStateDirectory: testPrivateStateRoot,
      projectContinuationIdentity,
      scriptExecutor: {
        execute: async ({ firingId, script, workspace }) => {
          executions += 1;
          expect(firingId).toBe(command.context.occurrenceId);
          expect(script).toEqual(command.context.script);
          expect(workspace.path).toBe("/runner/triggers/test/workspace");
          return {
            completedAt: new Date().toISOString(),
            error: null,
            exitCode: 0,
            occurrenceId: firingId,
            result: { delivered: true },
            status: "succeeded",
            stderr: "",
            stdout: "done\n",
          };
        },
      },
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => {
          return {
            instructions: undefined,
            path: "/runner/triggers/test/workspace",
          };
        },
      },
    });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    try {
      await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => runtime.activeTriggerOccurrenceIds().length === 0);
      expect(executions).toBe(1);
      expect(messages).toEqual([
        expect.objectContaining({
          environmentId,
          executionGeneration: 1,
          output: expect.objectContaining({
            occurrenceId: command.context.occurrenceId,
            result: { delivered: true },
            status: "succeeded",
          }),
          type: "runner.trigger-result",
        }),
      ]);

      await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
      expect(executions).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("immediately aborts an active Trigger program when the Host revokes its authority", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const seedCommand = triggerCommand(environmentId);
    const observedSignals: AbortSignal[] = [];
    const launchScopes: (string | undefined)[] = [];
    const containment = new ExecutionContainment({
      bootId: "boot-trigger-revocation-test",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    const terminate = vi.spyOn(containment, "terminate");
    const runtime = runtimeWithLeaseGrants({
      agentSkills: testAgentSkills,
      bootId: "boot-trigger-revocation-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(testPrivateStateRoot),
      privateStateDirectory: testPrivateStateRoot,
      containment,
      scriptExecutor: {
        execute: async ({ firingId, planLaunch, signal, workspace }) => {
          const plan = await planLaunch({
            environment: {},
            privateDirectory: testPrivateStateRoot,
            workspacePath: workspace.path,
          });
          launchScopes.push(
            plan({
              executable: process.execPath,
              args: [],
              cwd: workspace.path,
              environment: {},
            }).environment[executionScopeVariable],
          );
          observedSignals.push(signal);
          await new Promise<void>((resolvePromise) =>
            signal.addEventListener("abort", () => resolvePromise(), { once: true }),
          );
          return {
            completedAt: new Date().toISOString(),
            error: "Trigger program was canceled",
            exitCode: null,
            occurrenceId: firingId,
            result: null,
            status: "canceled",
            stderr: "",
            stdout: "",
          };
        },
      },
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => ({
          instructions: undefined,
          path: "/runner/triggers/test/workspace",
        }),
      },
    });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    try {
      for (let index = 0; index < 3; index += 1) {
        const commandId = createId("command");
        const command =
          index === 0
            ? seedCommand
            : {
                ...seedCommand,
                context: {
                  ...seedCommand.context,
                  executionGeneration: seedCommand.context.executionGeneration + index,
                },
                commandId,
                correlationId: CorrelationIdSchema.parse(commandId),
              };
        await expect(runtime.handleCommand(command, sink)).resolves.toEqual({
          status: "accepted",
        });
        await waitUntil(() => observedSignals.length === index + 1);
        const stale = createId("command");
        await expect(
          runtime.handleCommand(
            {
              type: "trigger.interrupt",
              commandId: stale,
              correlationId: CorrelationIdSchema.parse(stale),
              environmentId,
              occurrenceId: command.context.occurrenceId,
              executionGeneration: command.context.executionGeneration + 1,
            },
            sink,
          ),
        ).resolves.toEqual({ status: "accepted" });
        expect(observedSignals[index]?.aborted).toBe(false);
        const interruptId = createId("command");
        await expect(
          runtime.handleCommand(
            RunnerCommandSchema.parse({
              commandId: interruptId,
              correlationId: CorrelationIdSchema.parse(interruptId),
              environmentId,
              occurrenceId: command.context.occurrenceId,
              executionGeneration: command.context.executionGeneration,
              type: "trigger.interrupt",
            }),
            sink,
          ),
        ).resolves.toEqual({ status: "accepted" });
        expect(observedSignals[index]?.aborted).toBe(true);
        await waitUntil(() => runtime.activeTriggerOccurrenceIds().length === 0);
      }
      const replayed: RunnerOperationalReport[] = [];
      await runtime.attach(
        { ...testConnectionFence, leaseMs: 60_000, results: [], type: "host.executions.attached" },
        { send: async (report) => void replayed.push(report) },
      );
      await waitUntil(
        () => replayed.filter((report) => report.type === "runner.trigger-result").length === 3,
      );
      expect(replayed.filter((message) => message.type === "runner.trigger-result")).toEqual(
        [0, 1, 2].map((index) =>
          expect.objectContaining({
            executionGeneration: seedCommand.context.executionGeneration + index,
            output: expect.objectContaining({
              occurrenceId: seedCommand.context.occurrenceId,
              status: "canceled",
            }),
          }),
        ),
      );
      expect(messages.filter((message) => message.type === "runner.trigger-result")).toHaveLength(
        3,
      );
      const attemptIds = [1, 2, 3].map(
        (generation) => `${seedCommand.context.occurrenceId}:${generation}`,
      );
      expect(launchScopes).toEqual(attemptIds.map((id) => containment.scope(id)));
      expect(terminate.mock.calls.map(([id]) => id)).toEqual(attemptIds);
      expect(messages).toContainEqual(
        expect.objectContaining({
          output: expect.objectContaining({ status: "canceled" }),
          type: "runner.trigger-result",
        }),
      );
    } finally {
      await runtime.close();
    }
  });

  it("does not retain tombstones for missing execution interrupts", async () => {
    const registry = new HarnessRegistry();
    const environmentId = createId("environment");
    const run = executeCommand(environmentId);
    const trigger = triggerCommand(environmentId);
    let workspacePreparations = 0;
    let triggerExecutions = 0;
    const runtime = runtimeWithLeaseGrants({
      agentSkills: testAgentSkills,
      bootId: "boot-cancellation-reordering-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(testPrivateStateRoot),
      privateStateDirectory: testPrivateStateRoot,
      scriptExecutor: {
        execute: async () => {
          triggerExecutions += 1;
          throw new Error("Canceled Trigger must not execute");
        },
      },
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => {
          workspacePreparations += 1;
          throw new Error("Canceled execution must not prepare a Workspace");
        },
      },
    });
    const sink: RunnerMessageSink = { send: async () => undefined };
    try {
      for (let index = 0; index < 100; index += 1) {
        const runInterruptId = createId("command");
        const triggerInterruptId = createId("command");
        await expect(
          runtime.handleCommand(
            RunnerCommandSchema.parse({
              commandId: runInterruptId,
              correlationId: CorrelationIdSchema.parse(runInterruptId),
              environmentId,
              runId: run.context.runId,
              threadId: run.context.threadId,
              type: "run.interrupt",
            }),
            sink,
          ),
        ).resolves.toEqual({ status: "accepted" });
        await expect(
          runtime.handleCommand(
            RunnerCommandSchema.parse({
              commandId: triggerInterruptId,
              correlationId: CorrelationIdSchema.parse(triggerInterruptId),
              environmentId,
              occurrenceId: trigger.context.occurrenceId,
              type: "trigger.interrupt",
            }),
            sink,
          ),
        ).resolves.toEqual({ status: "accepted" });
      }

      await expect(runtime.handleCommand(run, sink)).resolves.toMatchObject({
        error: { code: "not_found", message: expect.stringContaining("unavailable") },
        status: "rejected",
      });
      expect(workspacePreparations).toBe(0);
      expect(triggerExecutions).toBe(0);
      expect(runtime.activeRunIds()).toEqual([]);
      expect(runtime.activeTriggerOccurrenceIds()).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  describe("a stopped Run on a shared engine", () => {
    /**
     * A Run on a shared engine leaves no process in its scope but the commands
     * it started: the engine's own work ends only when its session's stop does.
     */
    function sharedStopFixture(options: {
      readonly session: () => HarnessSession;
      readonly startGate?: Promise<void>;
      /** Resolved when a session open has reached the gate. */
      readonly openReached?: () => void;
      readonly settleMs?: number;
      readonly retryMs?: number;
      readonly unprovenLastResortMs?: number;
      readonly sharedEngineProcess?: boolean;
      readonly earlierBootsContained?: boolean;
      readonly listProcesses?: ConstructorParameters<
        typeof ExecutionContainment
      >[0]["listProcesses"];
      readonly watchSupervisor?: ConstructorParameters<typeof RunnerRuntime>[0]["watchSupervisor"];
    }) {
      const driver = new FakeHarnessDriver("test-driver", options.session);
      const create = driver.create.bind(driver);
      driver.create = async (input) => {
        const adapter = await create(input);
        const capabilities = {
          ...adapter.capabilities,
          sharedEngineProcess: options.sharedEngineProcess ?? true,
        };
        if (!options.startGate) return { ...adapter, capabilities };
        const gate = options.startGate;
        return {
          ...adapter,
          capabilities,
          startSession: async (context) => {
            options.openReached?.();
            await gate;
            return adapter.startSession(context);
          },
          resumeSession: async (reference, context) => {
            options.openReached?.();
            await gate;
            return adapter.resumeSession(reference, context);
          },
        };
      };
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      // One long-lived command the turn started, carrying the Run's scope.
      const command = { alive: true, signalled: [] as string[] };
      const environmentId = createId("environment");
      const runtime = runtimeWithLeaseGrants({
        nativeFsHelperBinary: testNativeFsHelperBinary,
        nodeExecutable: process.execPath,
        agentSkills: testAgentSkills,
        bootId: "boot-test",
        ...(options.earlierBootsContained !== undefined
          ? { earlierBootsContained: options.earlierBootsContained }
          : {}),
        ...(options.watchSupervisor !== undefined
          ? { watchSupervisor: options.watchSupervisor }
          : {}),
        browserHarnessExecutable: testBrowserHarnessExecutable,
        deploymentShape: testDeploymentShape,
        environmentId,
        harnesses: registry,
        dataDirectory: dirname(testPrivateStateRoot),
        privateStateDirectory: testPrivateStateRoot,
        projectContinuationIdentity,
        agentHome: {
          folder: async ({ path }: { readonly path: string }) => path,
          prepare: async () => ({ instructions: undefined, path: "/runner/runs/test/workspace" }),
        },
        containment: new ExecutionContainment({
          bootId: "boot-test",
          dataDirectory: dirname(testPrivateStateRoot),
          listProcesses:
            options.listProcesses ??
            (async () => {
              const scope = driver.context?.commandEnvironment[executionScopeVariable];
              return command.alive && scope
                ? [
                    {
                      identity: "command-1",
                      pid: 4_242,
                      ppid: 1,
                      scope,
                      signal: (name: NodeJS.Signals) => {
                        command.signalled.push(name);
                        command.alive = false;
                      },
                    },
                  ]
                : [];
            }),
        }),
        stopTimings: {
          graceMs: 20,
          sharedEngineSettleMs: options.settleMs ?? 10_000,
          ...(options.retryMs !== undefined ? { uncontainedRetryMs: options.retryMs } : {}),
          ...(options.unprovenLastResortMs !== undefined
            ? { unprovenLastResortMs: options.unprovenLastResortMs }
            : {}),
        },
      });
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          messages.push(message);
        },
      };
      const ends = () =>
        messages.flatMap((message) =>
          message.type === "runner.event" &&
          (message.event.type === "run.interrupted" ||
            message.event.type === "run.failed" ||
            message.event.type === "run.completed")
            ? [message.event]
            : [],
        );
      /** Fails when an end arrives within `ms`: what must not happen yet. */
      const noEndWithin = async (ms: number) =>
        expect(
          vi.waitFor(
            () => {
              if (ends().length === 0) throw new Error("no end yet");
            },
            { interval: 10, timeout: ms },
          ),
        ).rejects.toThrow("no end yet");
      return { command, driver, environmentId, ends, noEndWithin, registry, runtime, sink };
    }

    function stopOf(execute: Extract<RunnerCommand, { type: "run.execute" }>) {
      return {
        commandId: createId("command"),
        correlationId: execute.correlationId,
        environmentId: execute.environmentId,
        runId: execute.context.runId,
        threadId: execute.context.threadId,
        type: "run.interrupt" as const,
      };
    }

    function nextTurn(execute: Extract<RunnerCommand, { type: "run.execute" }>) {
      return RunnerCommandSchema.parse({
        ...execute,
        commandId: createId("command"),
        context: { ...execute.context, runId: createId("run") },
      }) as typeof execute;
    }

    it("ends the command on time, ends the Run when the stop settles, then opens the next turn", async () => {
      const stopped = deferred<void>();
      const f = sharedStopFixture({ session: () => new SharedEngineSession(stopped.promise) });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        // The command is ended on today's timing while the engine still stops.
        await waitUntil(() => !f.command.alive);
        await f.noEndWithin(300);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toMatchObject({
          status: "rejected",
        });
        stopped.resolve();
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]?.type).toBe("run.interrupted");
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        stopped.resolve();
        await f.runtime.close();
      }
    });

    it("stops a session that was still opening when the Run was stopped", async () => {
      const opened = deferred<void>();
      const reached = deferred<void>();
      const sessions: SharedEngineSession[] = [];
      const f = sharedStopFixture({
        session: () => {
          const session = new SharedEngineSession(Promise.resolve());
          sessions.push(session);
          return session;
        },
        startGate: opened.promise,
        openReached: () => reached.resolve(),
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await reached.promise;
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await f.noEndWithin(300);
        opened.resolve();
        await waitUntil(() => f.ends().length === 1);
        expect(sessions).toHaveLength(1);
        expect(sessions[0]!.stops).toBe(true);
        expect(f.ends()[0]?.type).toBe("run.interrupted");
      } finally {
        opened.resolve();
        await f.runtime.close();
      }
    });

    it("does not take a rejected shared-engine open as proof that the session stopped", async () => {
      const reached = deferred<void>();
      const rejected = deferred<void>();
      const driver = new FakeHarnessDriver(
        "test-driver",
        () => new SharedEngineSession(Promise.resolve()),
      );
      const create = driver.create.bind(driver);
      driver.create = async (input) => {
        const adapter = await create(input);
        return {
          ...adapter,
          capabilities: { ...adapter.capabilities, sharedEngineProcess: true },
          startSession: async () => {
            reached.resolve();
            await rejected.promise;
            throw new Error("Open rejected without proving stop");
          },
          resumeSession: async () => {
            reached.resolve();
            await rejected.promise;
            throw new Error("Open rejected without proving stop");
          },
        };
      };
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = runtimeWithLeaseGrants({
        nativeFsHelperBinary: testNativeFsHelperBinary,
        nodeExecutable: process.execPath,
        agentSkills: testAgentSkills,
        bootId: "boot-test",
        browserHarnessExecutable: testBrowserHarnessExecutable,
        deploymentShape: testDeploymentShape,
        environmentId,
        harnesses: registry,
        dataDirectory: dirname(testPrivateStateRoot),
        privateStateDirectory: testPrivateStateRoot,
        projectContinuationIdentity,
        agentHome: {
          folder: async ({ path }: { readonly path: string }) => path,
          prepare: async () => ({ instructions: undefined, path: "/runner/runs/test/workspace" }),
        },
        containment: new ExecutionContainment({
          bootId: "boot-test",
          dataDirectory: dirname(testPrivateStateRoot),
          listProcesses: async () => [],
        }),
        stopTimings: { graceMs: 20, sharedEngineSettleMs: 50, uncontainedRetryMs: 30 },
      });
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          messages.push(message);
        },
      };
      const ends = () =>
        messages.flatMap((message) =>
          message.type === "runner.event" &&
          (message.event.type === "run.interrupted" ||
            message.event.type === "run.failed" ||
            message.event.type === "run.completed")
            ? [message.event]
            : [],
        );
      const execute = executeCommand(environmentId);
      await reconcile(registry, execute);
      try {
        await runtime.handleCommand(execute, sink);
        await reached.promise;
        await runtime.handleCommand(stopOf(execute), sink);
        rejected.resolve();
        await waitUntil(() => ends().length === 1);
        expect(ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        expect(await runtime.handleCommand(nextTurn(execute), sink)).toEqual({
          status: "rejected",
          error: {
            code: "conflict",
            message:
              "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
            reason: "previous-stop-unconfirmed",
            retryable: true,
          },
        });
      } finally {
        rejected.resolve();
        await runtime.close();
      }
    });

    it("waits for a warm shared engine's stop past grace before resuming after a warm-key change", async () => {
      const stopSettled = deferred<void>();
      let resumeCalls = 0;
      let sessionIndex = 0;
      const driver = new FakeHarnessDriver("test-driver", () => {
        const index = ++sessionIndex;
        const stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
        return {
          providerSessionReference: "shared-warm-session",
          engineProcess: "shared" as const,
          events: stream,
          usable: true,
          async execute(): Promise<void> {
            publish(stream, { data: { status: "running" }, type: "run.started" });
            publish(stream, { data: { status: "completed" }, type: "run.completed" });
          },
          async interrupt(): Promise<void> {},
          async resolveRequest(): Promise<void> {},
          async releaseForReuse(): Promise<boolean> {
            return true;
          },
          rebind(): void {},
          async stop(): Promise<void> {
            if (index === 1) await stopSettled.promise;
            stream.close();
          },
        };
      });
      const create = driver.create.bind(driver);
      driver.create = async (input) => {
        const adapter = await create(input);
        return {
          ...adapter,
          capabilities: {
            ...adapter.capabilities,
            sharedEngineProcess: true,
            warmReuse: true,
          },
          resumeSession: async (reference, context) => {
            resumeCalls += 1;
            return adapter.resumeSession(reference, context);
          },
        };
      };
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = runtimeWithLeaseGrants({
        nativeFsHelperBinary: testNativeFsHelperBinary,
        nodeExecutable: process.execPath,
        agentSkills: testAgentSkills,
        bootId: "boot-test",
        browserHarnessExecutable: testBrowserHarnessExecutable,
        deploymentShape: testDeploymentShape,
        environmentId,
        harnesses: registry,
        dataDirectory: dirname(testPrivateStateRoot),
        privateStateDirectory: testPrivateStateRoot,
        projectContinuationIdentity,
        agentHome: {
          folder: async ({ path }: { readonly path: string }) => path,
          prepare: async () => ({ instructions: undefined, path: "/runner/runs/test/workspace" }),
        },
        containment: new ExecutionContainment({
          bootId: "boot-test",
          dataDirectory: dirname(testPrivateStateRoot),
          listProcesses: async () => [],
        }),
        stopTimings: { graceMs: 20, sharedEngineSettleMs: 10_000 },
      });
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          messages.push(message);
        },
      };
      const first = executeCommand(environmentId);
      await reconcile(registry, first);
      try {
        await runtime.handleCommand(first, sink);
        await waitUntil(() => runtime.activeRunIds().length === 0);

        // Changing accessMode changes the warm key, forcing the warm session to retire.
        const second = RunnerCommandSchema.parse({
          ...first,
          commandId: createId("command"),
          context: {
            ...first.context,
            accessMode: "approval-required",
            providerSessionReference: "shared-warm-session",
            runId: createId("run"),
          },
        }) as typeof first;
        await runtime.handleCommand(second, sink);
        // Past graceMs (20ms), session 1's stop has not settled yet: resumeSession must wait.
        await expect(
          vi.waitFor(
            () => {
              if (resumeCalls === 0) throw new Error("still waiting on warm stop");
            },
            { interval: 10, timeout: 120 },
          ),
        ).rejects.toThrow("still waiting on warm stop");
        expect(resumeCalls).toBe(0);

        stopSettled.resolve();
        await waitUntil(() => resumeCalls === 1);
        await waitUntil(() => runtime.activeRunIds().length === 0);
      } finally {
        stopSettled.resolve();
        await runtime.close();
      }
    });

    it("holds a stopped warm shared-engine thread once and does not release it when processes exit before session stop settles", async () => {
      const stopSettled = deferred<void>();
      let runCount = 0;
      let containmentUnknown = false;
      const interrupted = deferred<void>();
      const driver = new FakeHarnessDriver("test-driver", () => {
        const stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
        return {
          providerSessionReference: "shared-warm-hold",
          engineProcess: "shared" as const,
          events: stream,
          usable: true,
          async execute(): Promise<void> {
            runCount += 1;
            publish(stream, { data: { status: "running" }, type: "run.started" });
            if (runCount === 1) {
              publish(stream, { data: { status: "completed" }, type: "run.completed" });
              return;
            }
            await interrupted.promise;
            publish(stream, { data: { status: "interrupted" }, type: "run.interrupted" });
          },
          async interrupt(): Promise<void> {
            interrupted.resolve();
          },
          async resolveRequest(): Promise<void> {},
          async releaseForReuse(): Promise<boolean> {
            return true;
          },
          rebind(): void {},
          async stop(): Promise<void> {
            interrupted.resolve();
            await stopSettled.promise;
            stream.close();
          },
        };
      });
      const create = driver.create.bind(driver);
      driver.create = async (input) => {
        const adapter = await create(input);
        return {
          ...adapter,
          capabilities: {
            ...adapter.capabilities,
            sharedEngineProcess: true,
            warmReuse: true,
          },
        };
      };
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = runtimeWithLeaseGrants({
        nativeFsHelperBinary: testNativeFsHelperBinary,
        nodeExecutable: process.execPath,
        agentSkills: testAgentSkills,
        bootId: "boot-test",
        browserHarnessExecutable: testBrowserHarnessExecutable,
        deploymentShape: testDeploymentShape,
        environmentId,
        harnesses: registry,
        dataDirectory: dirname(testPrivateStateRoot),
        privateStateDirectory: testPrivateStateRoot,
        projectContinuationIdentity,
        agentHome: {
          folder: async ({ path }: { readonly path: string }) => path,
          prepare: async () => ({ instructions: undefined, path: "/runner/runs/test/workspace" }),
        },
        containment: new ExecutionContainment({
          bootId: "boot-test",
          dataDirectory: dirname(testPrivateStateRoot),
          listProcesses: async () => {
            if (containmentUnknown) throw new Error("process scan temporarily unavailable");
            return [];
          },
        }),
        stopTimings: { graceMs: 20, sharedEngineSettleMs: 50, uncontainedRetryMs: 30 },
      });
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          messages.push(message);
        },
      };
      const first = executeCommand(environmentId);
      await reconcile(registry, first);
      try {
        await runtime.handleCommand(first, sink);
        await waitUntil(() => runtime.activeRunIds().length === 0);

        const second = RunnerCommandSchema.parse({
          ...first,
          commandId: createId("command"),
          context: {
            ...first.context,
            providerSessionReference: "shared-warm-hold",
            runId: createId("run"),
          },
        }) as typeof first;
        await runtime.handleCommand(second, sink);
        await waitUntil(() => runCount === 2);

        // Both process containment AND session.stop() fail to settle within the bound.
        containmentUnknown = true;
        await runtime.handleCommand(stopOf(second), sink);
        await waitUntil(() => runtime.activeRunIds().length === 0);

        // Now processes become provably gone, while session.stop() is STILL pending.
        containmentUnknown = false;
        // Wait past uncontainedRetryMs (30 ms) so any duplicate timer would fire.
        await expect(
          vi.waitFor(
            async () => {
              const decision = await runtime.handleCommand(nextTurn(second), sink);
              if (decision.status === "rejected") throw new Error("still held");
            },
            { interval: 20, timeout: 150 },
          ),
        ).rejects.toThrow("still held");
        expect(await runtime.handleCommand(nextTurn(second), sink)).toEqual({
          status: "rejected",
          error: {
            code: "conflict",
            message:
              "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
            reason: "previous-stop-unconfirmed",
            retryable: true,
          },
        });

        // Once session.stop() finally settles, the hold releases cleanly.
        stopSettled.resolve();
        await vi.waitFor(async () =>
          expect(await runtime.handleCommand(nextTurn(second), sink)).toEqual({
            status: "accepted",
          }),
        );
      } finally {
        stopSettled.resolve();
        await runtime.close();
      }
    });

    it("retires the shared engine when session.stop() rejects and releases the task once the retired process exits", async () => {
      let failStop!: (error: Error) => void;
      const failed = new Promise<void>((_resolve, reject) => {
        failStop = reject;
      });
      failed.catch(() => undefined);
      const retired = deferred<void>();
      let retireCalls = 0;
      const driver = new FakeHarnessDriver(
        "test-driver",
        () =>
          new SharedEngineSession(failed, "shared", async () => {
            retireCalls += 1;
            await retired.promise;
          }),
      );
      const create = driver.create.bind(driver);
      driver.create = async (input) => {
        const adapter = await create(input);
        return {
          ...adapter,
          capabilities: { ...adapter.capabilities, sharedEngineProcess: true },
        };
      };
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = runtimeWithLeaseGrants({
        nativeFsHelperBinary: testNativeFsHelperBinary,
        nodeExecutable: process.execPath,
        agentSkills: testAgentSkills,
        bootId: "boot-test",
        browserHarnessExecutable: testBrowserHarnessExecutable,
        deploymentShape: testDeploymentShape,
        environmentId,
        harnesses: registry,
        dataDirectory: dirname(testPrivateStateRoot),
        privateStateDirectory: testPrivateStateRoot,
        projectContinuationIdentity,
        agentHome: {
          folder: async ({ path }: { readonly path: string }) => path,
          prepare: async () => ({ instructions: undefined, path: "/runner/runs/test/workspace" }),
        },
        containment: new ExecutionContainment({
          bootId: "boot-test",
          dataDirectory: dirname(testPrivateStateRoot),
          listProcesses: async () => [],
        }),
        stopTimings: { graceMs: 20, sharedEngineSettleMs: 50, uncontainedRetryMs: 30 },
      });
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          messages.push(message);
        },
      };
      const ends = () =>
        messages.flatMap((message) =>
          message.type === "runner.event" &&
          (message.event.type === "run.interrupted" ||
            message.event.type === "run.failed" ||
            message.event.type === "run.completed")
            ? [message.event]
            : [],
        );
      const execute = executeCommand(environmentId);
      await reconcile(registry, execute);
      try {
        await runtime.handleCommand(execute, sink);
        await waitUntil(() => driver.contexts.length === 1);
        failStop(new Error("Codex session stop rejected"));
        await runtime.handleCommand(stopOf(execute), sink);
        await waitUntil(() => ends().length === 1);
        expect(retireCalls).toBe(1);
        expect(ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        // Held while the retired server process has not exited yet.
        expect(await runtime.handleCommand(nextTurn(execute), sink)).toMatchObject({
          status: "rejected",
        });
        expect(
          await runtime.handleCommand(
            { ...stopOf(execute), bindingGeneration: execute.context.bindingGeneration },
            sink,
          ),
        ).toMatchObject({ status: "rejected" });

        // Process exit is the evidence: Stop now confirms the end and the task is free.
        retired.resolve();
        await vi.waitFor(async () =>
          expect(
            await runtime.handleCommand(
              { ...stopOf(execute), bindingGeneration: execute.context.bindingGeneration },
              sink,
            ),
          ).toEqual({ status: "accepted" }),
        );
        await vi.waitFor(async () =>
          expect(await runtime.handleCommand(nextTurn(execute), sink)).toEqual({
            status: "accepted",
          }),
        );
      } finally {
        retired.resolve();
        await runtime.close();
      }
    });

    it("says the end is unverified and holds the task when the stop outlasts its bound", async () => {
      const stopped = deferred<void>();
      const f = sharedStopFixture({
        session: () => new SharedEngineSession(stopped.promise),
        settleMs: 50,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "rejected",
          error: {
            code: "conflict",
            message:
              "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
            reason: "previous-stop-unconfirmed",
            retryable: true,
          },
        });
        // A second Stop proves nothing while the engine is still stopping.
        expect(
          await f.runtime.handleCommand(
            { ...stopOf(execute), bindingGeneration: execute.context.bindingGeneration },
            f.sink,
          ),
        ).toMatchObject({ status: "rejected" });
        // Once it settles, the task is free again and a Stop reports the end.
        stopped.resolve();
        await vi.waitFor(async () =>
          expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
            status: "accepted",
          }),
        );
      } finally {
        stopped.resolve();
        await f.runtime.close();
      }
    });

    it("never takes a stop that failed on a shared engine for the engine's end", async () => {
      let failStop!: (error: Error) => void;
      const failed = new Promise<void>((_resolve, reject) => {
        failStop = reject;
      });
      failed.catch(() => undefined);
      const f = sharedStopFixture({
        session: () => new SharedEngineSession(failed),
        settleMs: 50,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        failStop(new Error("Codex never said the conversation closed"));
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "rejected",
          error: {
            code: "conflict",
            message:
              "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
            reason: "previous-stop-unconfirmed",
            retryable: true,
          },
        });
      } finally {
        await f.runtime.close();
      }
    });

    it("ends a Run on its own engine on today's timing, without waiting for the engine's stop", async () => {
      const stopped = deferred<void>();
      const f = sharedStopFixture({
        session: () => new SharedEngineSession(stopped.promise, "own"),
        sharedEngineProcess: false,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]?.type).toBe("run.interrupted");
        expect(f.command.alive).toBe(false);
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        stopped.resolve();
        await f.runtime.close();
      }
    });

    it("holds the Thread and ends unproven when a dedicated engine stopped while opening settles past the bound, and lifts only after the late open stops and containment is proven", async () => {
      const opened = deferred<void>();
      const reached = deferred<void>();
      const sessions: SharedEngineSession[] = [];
      let lateProcessAlive = false;
      let containmentChecks = 0;
      const f = sharedStopFixture({
        session: () => {
          lateProcessAlive = true;
          const session = new SharedEngineSession(
            Promise.resolve().then(() => {
              lateProcessAlive = false;
            }),
            "own",
          );
          sessions.push(session);
          return session;
        },
        listProcesses: async () => {
          containmentChecks += 1;
          return lateProcessAlive
            ? [{ identity: "late-dedicated-1", pid: 99_101, ppid: 1, scope: null }]
            : [];
        },
        startGate: opened.promise,
        openReached: () => reached.resolve(),
        settleMs: 120,
        sharedEngineProcess: false,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await reached.promise;
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        // The open has not settled yet, so the Thread stays held.
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toMatchObject({
          status: "rejected",
          error: { code: "conflict", retryable: true },
        });
        const checksBeforeOpen = containmentChecks;
        // Once the late open resolves AFTER Stop was acknowledged, it is stopped,
        // containment is checked again, and only then does the Thread unlock.
        opened.resolve();
        await waitUntil(() => sessions.length >= 1 && sessions[0]!.stops);
        await vi.waitFor(async () => {
          const decision = await f.runtime.handleCommand(nextTurn(execute), f.sink);
          expect(decision.status).toBe("accepted");
        });
        expect(containmentChecks).toBeGreaterThan(checksBeforeOpen);
      } finally {
        opened.resolve();
        await f.runtime.close();
      }
    });

    it("waits within the bound for a dedicated engine stopped while opening, stops its late session, re-checks containment, and proves it stopped", async () => {
      const opened = deferred<void>();
      const reached = deferred<void>();
      const sessions: SharedEngineSession[] = [];
      let lateProcessAlive = false;
      const f = sharedStopFixture({
        session: () => {
          lateProcessAlive = true;
          const session = new SharedEngineSession(
            Promise.resolve().then(() => {
              lateProcessAlive = false;
            }),
            "own",
          );
          sessions.push(session);
          return session;
        },
        listProcesses: async () =>
          lateProcessAlive
            ? [{ identity: "late-dedicated-2", pid: 99_102, ppid: 1, scope: null }]
            : [],
        startGate: opened.promise,
        openReached: () => reached.resolve(),
        settleMs: 2_000,
        sharedEngineProcess: false,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await reached.promise;
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        // Stop must NOT report proven before the open settles, and the Thread must reject new work.
        await Promise.resolve();
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toMatchObject({
          status: "rejected",
          error: { code: "conflict", retryable: true },
        });
        expect(f.ends()).toHaveLength(0);
        opened.resolve();
        await waitUntil(() => f.ends().length === 1);
        expect(sessions).toHaveLength(1);
        expect(sessions[0]!.stops).toBe(true);
        expect(lateProcessAlive).toBe(false);
        expect(f.ends()[0]?.type).toBe("run.interrupted");
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        opened.resolve();
        await f.runtime.close();
      }
    });

    it("S1: polls and contains a late-spawning dedicated engine whose session.stop() hangs even after the last-resort timer fired early", async () => {
      const opened = deferred<void>();
      const reached = deferred<void>();
      const neverSettlingStop = new Promise<void>(() => undefined);
      let lateProcessAlive = false;
      let signalCount = 0;
      let listCallsWhileOpenPending = 0;
      let openSettled = false;
      const f = sharedStopFixture({
        session: () => {
          openSettled = true;
          lateProcessAlive = true;
          return new SharedEngineSession(neverSettlingStop, "own");
        },
        listProcesses: async () => {
          if (!openSettled) listCallsWhileOpenPending += 1;
          const scope = f.driver.context?.commandEnvironment[executionScopeVariable];
          return lateProcessAlive && scope
            ? [
                {
                  identity: "late-dedicated-s1",
                  pid: 99_151,
                  ppid: 1,
                  scope,
                  signal: () => {
                    signalCount += 1;
                    // Survive the first SIGTERM so the Runner must terminate/poll after the late open.
                    if (signalCount >= 2) lateProcessAlive = false;
                  },
                },
              ]
            : [];
        },
        startGate: opened.promise,
        openReached: () => reached.resolve(),
        settleMs: 60,
        retryMs: 30,
        unprovenLastResortMs: 40,
        sharedEngineProcess: false,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await reached.promise;
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        // Wait until the early last-resort timer has already fired while the open is still pending.
        const checksAtUnproven = listCallsWhileOpenPending;
        await waitUntil(() => listCallsWhileOpenPending > checksAtUnproven);
        // Now the dedicated open spawns its process and returns a session whose stop() hangs forever.
        opened.resolve();
        // The Runner must terminate and poll the Run's scope after the late open settles,
        // kill the late process, lift the hold, and send the verified run.interrupted receipt.
        await waitUntil(() => !lateProcessAlive && signalCount >= 2);
        await waitUntil(() => f.ends().some((event) => event.type === "run.interrupted"));
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        opened.resolve();
        await f.runtime.close();
      }
    });

    it("H5(a): runs its own scoped last resort within a bound after an unproven stop, lifting the hold and sending late confirmation", async () => {
      let retiredReason: string | undefined;
      let processAlive = true;
      const stopGate = deferred<void>();
      const session = new SharedEngineSession(stopGate.promise, "shared", async (reason) => {
        retiredReason = reason;
        stopGate.resolve();
      });
      const f = sharedStopFixture({
        session: () => session,
        listProcesses: async () =>
          processAlive ? [{ identity: "h5a-proc", pid: 99_201, ppid: 1, scope: null }] : [],
        settleMs: 30,
        retryMs: 60_000,
        unprovenLastResortMs: 60,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        // Stop hangs past settleMs -> Run ends unproven and holds the Thread.
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        const blocked = await f.runtime.handleCommand(nextTurn(execute), f.sink);
        expect(blocked).toMatchObject({
          status: "rejected",
          error: { code: "conflict", retryable: true, reason: "previous-stop-unconfirmed" },
        });
        // Once the process exits, the Runner's automatic last resort (scoped retire + containment)
        // lifts the hold and emits the confirmed-stopped run.interrupted receipt.
        processAlive = false;
        await waitUntil(() => retiredReason !== undefined);
        await waitUntil(() => f.ends().some((event) => event.type === "run.interrupted"));
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        stopGate.resolve();
        await f.runtime.close();
      }
    });

    it("H5(b): rechecks a held Thread on demand via recheckThreadStop and keeps holding until proven", async () => {
      let allowRetire = false;
      const stopGate = deferred<void>();
      const session = new SharedEngineSession(stopGate.promise, "shared", async () => {
        if (!allowRetire) throw new Error("engine still busy");
        stopGate.resolve();
      });
      const f = sharedStopFixture({
        session: () => session,
        settleMs: 30,
        retryMs: 60_000,
        unprovenLastResortMs: 60_000,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        await waitUntil(() => f.runtime.activeRunIds().length === 0);

        // First recheck cannot prove the stop -> stays false and thread remains held.
        expect(await f.runtime.recheckThreadStop(execute.context.threadId)).toEqual({
          proven: false,
        });
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toMatchObject({
          status: "rejected",
          error: { code: "conflict", reason: "previous-stop-unconfirmed", retryable: true },
        });

        // Once the scoped retire succeeds, recheckThreadStop proves the stop, lifts
        // the hold, and sends the late confirmation receipt.
        allowRetire = true;
        expect(await f.runtime.recheckThreadStop(execute.context.threadId)).toEqual({
          proven: true,
        });
        await waitUntil(() => f.ends().some((event) => event.type === "run.interrupted"));
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        stopGate.resolve();
        await f.runtime.close();
      }
    });

    it("rechecks containment when an already-open shared session settles after stopGraceMs within sharedEngineSettleMs", async () => {
      const stopGate = deferred<void>();
      let stopSettled = false;
      let listCalls = 0;
      const session = new SharedEngineSession(stopGate.promise, "shared");
      const f = sharedStopFixture({
        session: () => session,
        listProcesses: async () => {
          listCalls += 1;
          if (!stopSettled) throw new Error("transient ps read failed during initial stop grace");
          return [];
        },
        settleMs: 2_000,
        retryMs: 60_000,
        unprovenLastResortMs: 60_000,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        // Pass 1 runs before stopEngine(); Pass 2 runs after stopGraceMs expires and fails.
        await waitUntil(() => listCalls >= 2);
        const callsBeforeSettle = listCalls;
        stopSettled = true;
        stopGate.resolve();
        await waitUntil(() => f.ends().length === 1);
        expect(listCalls).toBeGreaterThan(callsBeforeSettle);
        expect(f.ends()[0]).toMatchObject({ type: "run.interrupted" });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        stopGate.resolve();
        await f.runtime.close();
      }
    });

    it("lifts an unproven hold when scoped retireEngine resolves after sharedEngineSettleMs while session.stop remains hung", async () => {
      const neverSettlingStop = deferred<void>();
      const retireGate = deferred<void>();
      let retireCalls = 0;
      const session = new SharedEngineSession(neverSettlingStop.promise, "shared", async () => {
        retireCalls += 1;
        await retireGate.promise;
      });
      const f = sharedStopFixture({
        session: () => session,
        listProcesses: async () => [],
        settleMs: 30,
        retryMs: 60_000,
        unprovenLastResortMs: 60_000,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        expect(f.ends()[0]).toMatchObject({
          type: "run.failed",
          data: { code: runTerminationUnprovenCode },
        });
        await waitUntil(() => f.runtime.activeRunIds().length === 0);

        expect(await f.runtime.recheckThreadStop(execute.context.threadId)).toEqual({
          proven: false,
        });
        expect(retireCalls).toBe(1);
        expect(await f.runtime.recheckThreadStop(execute.context.threadId)).toEqual({
          proven: false,
        });
        expect(retireCalls).toBe(1);

        retireGate.resolve();
        await waitUntil(() => f.ends().some((event) => event.type === "run.interrupted"));
        expect(await f.runtime.handleCommand(nextTurn(execute), f.sink)).toEqual({
          status: "accepted",
        });
      } finally {
        retireGate.resolve();
        neverSettlingStop.resolve();
        await f.runtime.close();
      }
    });

    it("rejects repeated run.interrupt without polling containment while a shared engine stop is still pending", async () => {
      const stopGate = deferred<void>();
      let listCalls = 0;
      const session = new SharedEngineSession(stopGate.promise, "shared");
      const f = sharedStopFixture({
        session: () => session,
        listProcesses: async () => {
          listCalls += 1;
          return [];
        },
        settleMs: 30,
        retryMs: 60_000,
        unprovenLastResortMs: 60_000,
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        await waitUntil(() => f.runtime.activeRunIds().length === 0);

        const callsBeforeRetry = listCalls;
        await expect(
          f.runtime.handleCommand(
            { ...stopOf(execute), bindingGeneration: execute.context.bindingGeneration },
            f.sink,
          ),
        ).resolves.toMatchObject({
          status: "rejected",
          error: { retryable: true, message: "Run containment could not be verified" },
        });
        expect(listCalls).toBe(callsBeforeRetry);
        expect(f.ends().some((event) => event.type === "run.interrupted")).toBe(false);

        stopGate.resolve();
        await waitUntil(() => f.ends().some((event) => event.type === "run.interrupted"));
      } finally {
        stopGate.resolve();
        await f.runtime.close();
      }
    });

    describe("looks every few minutes", () => {
      const minute = 60_000;
      const looks = async (
        play: (at: {
          /** The minutes that pass before a script begins; whether another is expected then. */
          readonly look: (minutes: number) => Promise<boolean>;
          readonly expected: (minutes: number) => boolean;
        }) => Promise<void>,
      ) => {
        const f = sharedStopFixture({
          session: () => new SharedEngineSession(Promise.resolve(), "shared"),
        });
        let now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        const expected = (minutes: number) => {
          now += minutes * minute;
          return f.runtime.expectsLook();
        };
        try {
          await play({
            expected,
            look: async (minutes) => {
              now += minutes * minute;
              await expect(
                f.runtime.handleCommand(triggerCommand(f.environmentId), f.sink),
              ).resolves.toMatchObject({ status: "accepted" });
              return expected(0);
            },
          });
        } finally {
          clock.mockRestore();
          await f.runtime.close();
        }
      };

      it("expects the next one until it stays away, and none between rare ones", () =>
        looks(async ({ look, expected }) => {
          expect(await look(0)).toBe(false);
          expect(await look(60)).toBe(false);
          expect(await look(2)).toBe(true);
          // Another automation begins a moment later.
          expect(await look(0.002)).toBe(true);
          expect(expected(0.6)).toBe(true);
          expect(expected(2)).toBe(false);
        }));

      it("expects none once the clock is set back", () =>
        looks(async ({ look, expected }) => {
          await look(0);
          expect(await look(1)).toBe(true);
          expect(expected(-60)).toBe(false);
          expect(await look(0)).toBe(false);
          expect(await look(1)).toBe(true);
        }));
    });

    it("knows whether anybody has asked anything of it lately", async () => {
      const f = sharedStopFixture({
        session: () => new SharedEngineSession(Promise.resolve(), "shared"),
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      const now = vi.spyOn(performance, "now");
      try {
        expect(f.runtime.onlyLooked()).toBe(false);
        await f.runtime.handleCommand(triggerCommand(f.environmentId), f.sink);
        expect(f.runtime.onlyLooked()).toBe(true);
        expect(f.runtime.runsQuietMs()).toBe(Infinity);
        await f.runtime.handleCommand(execute, f.sink);
        expect(f.runtime.onlyLooked()).toBe(false);
        expect(f.runtime.runsQuietMs()).toBe(0);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.runtime.activeRunIds().length === 0);
        // The person may still be reading what it did.
        expect(f.runtime.onlyLooked()).toBe(false);
        const ended = performance.now();
        expect(f.runtime.runsQuietMs()).toBeLessThan(30_000);
        now.mockReturnValue(ended + 5 * 60_000);
        expect(f.runtime.runsQuietMs()).toBeGreaterThanOrEqual(5 * 60_000);
        // Since then the computer has slept, and woke for a person who only looked.
        expect(f.runtime.onlyLooked()).toBe(true);
        await f.runtime.handleCommand(triggerCommand(f.environmentId), f.sink);
        expect(f.runtime.onlyLooked()).toBe(true);
        // Whoever opened a file there may open the next.
        f.runtime.asked();
        expect(f.runtime.onlyLooked()).toBe(false);
      } finally {
        now.mockRestore();
        await f.runtime.close();
      }
    });

    it("A2: refuses trigger.execute and omits Watches for an anchor thread held on an unconfirmed Stop", async () => {
      const stopGate = deferred<void>();
      const session = new SharedEngineSession(stopGate.promise, "shared");
      const reconciledDesired: string[][] = [];
      const f = sharedStopFixture({
        session: () => session,
        settleMs: 30,
        retryMs: 60_000,
        unprovenLastResortMs: 60_000,
        watchSupervisor: {
          activeActivationIds: () => [],
          close: async () => undefined,
          connectionLost: async () => undefined,
          reconcile: async (command) => {
            reconciledDesired.push(command.desired.map((item) => item.activationId));
          },
        },
      });
      const execute = executeCommand(f.environmentId);
      await reconcile(f.registry, execute);
      try {
        await f.runtime.handleCommand(execute, f.sink);
        await waitUntil(() => f.driver.contexts.length === 1);
        await f.runtime.handleCommand(stopOf(execute), f.sink);
        await waitUntil(() => f.ends().length === 1);
        await waitUntil(() => f.runtime.activeRunIds().length === 0);

        const heldTrigger = triggerCommand(f.environmentId);
        const anchoredTrigger: Extract<RunnerCommand, { type: "trigger.execute" }> = {
          ...heldTrigger,
          context: {
            ...heldTrigger.context,
            anchorThreadId: execute.context.threadId,
          },
        };
        expect(await f.runtime.handleCommand(anchoredTrigger, f.sink)).toMatchObject({
          status: "rejected",
          error: { code: "conflict", reason: "previous-stop-unconfirmed", retryable: true },
        });

        const heldActivationId = createId("triggerWatchActivation");
        const otherActivationId = createId("triggerWatchActivation");
        const watchReconcile = RunnerCommandSchema.parse({
          commandId: createId("command"),
          correlationId: CorrelationIdSchema.parse("a2-watch-reconcile"),
          desired: [
            {
              activationId: heldActivationId,
              workspace: {
                kind: "agent-home",
                folder: { computerId: createId("runner"), path: "/runner/home" },
              },
              anchorThreadId: execute.context.threadId,
              capabilities: {
                browserCdp: null,
                mcp: {
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                  token: "mcp-1",
                },
              },
              executionGeneration: 1,
              revisionId: createId("triggerRevision"),
              triggerId: createId("trigger"),
            },
            {
              activationId: otherActivationId,
              workspace: {
                kind: "agent-home",
                folder: { computerId: createId("runner"), path: "/runner/home" },
              },
              anchorThreadId: createId("thread"),
              capabilities: {
                browserCdp: null,
                mcp: {
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                  token: "mcp-2",
                },
              },
              executionGeneration: 1,
              revisionId: createId("triggerRevision"),
              triggerId: createId("trigger"),
            },
          ],
          environmentId: f.environmentId,
          reconcileGeneration: 1,
          type: "watch.reconcile",
        }) as Extract<RunnerCommand, { type: "watch.reconcile" }>;
        expect(await f.runtime.handleCommand(watchReconcile, f.sink)).toEqual({
          status: "accepted",
        });
        expect(reconciledDesired).toEqual([[otherActivationId]]);
      } finally {
        stopGate.resolve();
        await f.runtime.close();
      }
    });

    it("S2: recheckThreadStop on a fresh Runner with empty maps returns proven=false when earlier-boot reap was unknown, and proven=true only when verified", async () => {
      const unknownRunner = sharedStopFixture({
        session: () => new SharedEngineSession(Promise.resolve()),
        earlierBootsContained: false,
      });
      const verifiedRunner = sharedStopFixture({
        session: () => new SharedEngineSession(Promise.resolve()),
        earlierBootsContained: true,
      });
      try {
        // A fresh Runner with no record of the held attempt and no verified earlier-boot
        // reap has no evidence that an earlier boot's stop completed.
        expect(await unknownRunner.runtime.recheckThreadStop(createId("thread"))).toEqual({
          proven: false,
        });
        // Only when the Runner's own startup reap verified earlier boots are gone does
        // an empty-map recheck return proven=true.
        expect(await verifiedRunner.runtime.recheckThreadStop(createId("thread"))).toEqual({
          proven: true,
        });
      } finally {
        await unknownRunner.runtime.close();
        await verifiedRunner.runtime.close();
      }
    });
  });

  // Codex makes `writableRoots` its sandbox's writable roots and Claude its
  // additional directories, so this is what both engines are handed.
  it("hands a task without personal context its own folder only, never Agent home", async () => {
    const driver = new FakeHarnessDriver("claude");
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const agentHome = {
      folder: async ({ path }: { readonly path: string }) => path,
      prepare: async () => ({ instructions: undefined, path: "/runner/runs/test/workspace" }),
    };
    const environmentId = createId("environment");
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(testPrivateStateRoot),
      privateStateDirectory: testPrivateStateRoot,
      projectContinuationIdentity,
      agentHome,
    });
    const sink: RunnerMessageSink = { send: async () => undefined };
    const personal = executeCommand(environmentId, "claude");
    const command = RunnerCommandSchema.parse({
      ...personal,
      context: { ...personal.context, personalContext: false },
    }) as typeof personal;
    await reconcile(registry, command);

    await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
    await waitUntil(() => runtime.activeRunIds().length === 0);

    const context = driver.context!;
    expect(context.workspacePath).not.toBe("/runner/runs/test/workspace");
    expect(context.writableRoots).toEqual([context.workspacePath]);
    expect(context.environment.OPENSTEER_AGENT_WORKSPACE).toBe(context.workspacePath);
  });

  it("hands an engine that reads its working folder's AGENTS.md only the other instructions", async () => {
    const driver = new FakeHarnessDriver();
    driver.capabilities = { ...fakeHarnessCapabilities, readsWorkingFolderInstructions: true };
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(testPrivateStateRoot),
      privateStateDirectory: testPrivateStateRoot,
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => ({
          instructions: "Home rules.\n\nFolder rules.",
          instructionsBeyondWorkingFolder: "Home rules.",
          path: "/runner/runs/test/workspace",
        }),
      },
    });
    const sink: RunnerMessageSink = { send: async () => undefined };
    const command = executeCommand(environmentId);
    await reconcile(registry, command);

    await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
    await waitUntil(() => runtime.activeRunIds().length === 0);

    expect(driver.context?.instructions).toBe("Home rules.");
  });

  it.each([
    ["keeps", "Folder rules.", 1],
    ["retires", "Changed folder rules.", 2],
  ] as const)(
    "%s a warm engine that reads its working folder's AGENTS.md as that file stays or changes",
    async (_, nextFolderRules, engines) => {
      const sessions: FakeHarnessSession[] = [];
      const driver = new FakeHarnessDriver("test-driver", () => {
        const session = Object.assign(new FakeHarnessSession(), {
          releaseForReuse: async () => true,
        });
        vi.spyOn(session, "stop");
        sessions.push(session);
        return session;
      });
      driver.capabilities = {
        ...fakeHarnessCapabilities,
        readsWorkingFolderInstructions: true,
        warmReuse: true,
      };
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const containment = new ExecutionContainment({
        bootId: "warm-instructions-test",
        dataDirectory: testPrivateStateRoot,
        listProcesses: async () => [],
      });
      vi.spyOn(containment, "liveRoots").mockResolvedValue(1);
      let folderRules = "Folder rules.";
      const runtime = configuredRuntime({
        environmentId,
        registry,
        containment,
        // The engine is handed only Agent home's rules; it reads the folder's itself.
        workspacePrepare: async () => ({
          instructions: `Home rules.\n\n${folderRules}`,
          instructionsBeyondWorkingFolder: "Home rules.",
          path: "/runner/runs/test/workspace",
        }),
      });
      const put = vi.spyOn(WarmEnginePool.prototype, "put");
      const sink: RunnerMessageSink = { send: async () => undefined };
      const first = executeCommand(environmentId);
      await reconcile(registry, first);
      try {
        await runtime.handleCommand(first, sink);
        await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
        folderRules = nextFolderRules;
        const second = RunnerCommandSchema.parse({
          ...first,
          commandId: createId("command"),
          context: {
            ...first.context,
            providerSessionReference: "fake-provider-session",
            runId: createId("run"),
          },
        }) as typeof first;
        await runtime.handleCommand(second, sink);
        await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
        expect(sessions).toHaveLength(engines);
        expect(sessions[0]!.stop).toHaveBeenCalledTimes(engines - 1);
      } finally {
        await runtime.close();
        put.mockRestore();
      }
    },
  );

  it("normalizes a run, fences its session, and emits terminal status", async () => {
    const driver = new FakeHarnessDriver();
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);

    let mounts = 0;
    const agentHome = {
      folder: async ({ path }: { readonly path: string }) => path,
      prepare: async () => {
        mounts += 1;
        return { instructions: "Be precise.", path: "/runner/runs/test/workspace" };
      },
    };
    const environmentId = createId("environment");
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(testPrivateStateRoot),
      privateStateDirectory: testPrivateStateRoot,
      projectContinuationIdentity,
      agentHome,
    });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    const command = executeCommand(environmentId);
    await reconcile(registry, command);

    await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
    await waitUntil(() => runtime.activeRunIds().length === 0);

    expect(mounts).toBe(1);
    expect(driver.context?.instructions).toBe("Be precise.");
    expect(homeFolder(command).path).toBe("/runner/runs/control/workspace");
    expect(driver.context?.environment.OPENSTEER_AGENT_WORKSPACE).toBe(
      "/runner/runs/test/workspace",
    );
    expect(driver.context?.environment.OPENSTEER_BROWSER_CDP_WS).toMatch(
      /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[A-Za-z0-9_-]+$/u,
    );
    expect(driver.context?.environment.OPENSTEER_BROWSER_HARNESS).toBe(
      testBrowserHarnessExecutable,
    );
    expect(driver.context?.environment.PATH).toBe(process.env.PATH);
    expect(driver.context?.environment[executionScopeVariable]).toBeUndefined();
    // Every model command sees the Run's own variables, its scope among them;
    // PATH only when machine access changed it.
    expect(driver.context?.commandEnvironment).toEqual({
      OPENSTEER_AGENT_WORKSPACE: "/runner/runs/test/workspace",
      OPENSTEER_BROWSER_CDP_WS: driver.context?.environment.OPENSTEER_BROWSER_CDP_WS,
      OPENSTEER_BROWSER_HARNESS: testBrowserHarnessExecutable,
      [executionScopeVariable]: expect.stringMatching(
        new RegExp(`\\.${command.context.runId}-${command.context.bindingGeneration}$`, "u"),
      ),
    });
    // Without a sandbox the engine may be shared: nothing of the Run is in its launch.
    const sharedEngine = driver.context?.sharedEngine;
    expect(sharedEngine?.workingDirectory).toBe(
      join(testPrivateStateRoot, "engines", command.context.harnessInstanceId),
    );
    expect(sharedEngine?.environment.PATH).toBe(process.env.PATH);
    expect(sharedEngine?.environment.OPENSTEER_BROWSER_CDP_WS).toBeUndefined();
    expect(
      sharedEngine?.wrapProcessLaunch({
        args: [],
        cwd: sharedEngine.workingDirectory,
        environment: {},
        executable: "/opt/engine",
      }).environment[executionScopeVariable],
    ).toMatch(new RegExp(`\\.engine-${command.context.harnessInstanceId}$`, "u"));
    expect(messages[0]).toMatchObject({
      bindingGeneration: command.context.bindingGeneration,
      type: "runner.session-bound",
    });
    const events = messages.flatMap((message) =>
      message.type === "runner.event" ? [message.event] : [],
    );
    expect(events.map((event) => [event.ordinal, event.type])).toEqual([
      [0, "run.started"],
      [1, "assistant.message"],
      [2, "run.completed"],
    ]);

    await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    expect(mounts).toBe(1);
    await runtime.close();
  });

  it.each(
    harnessCatalog.flatMap(({ kind }) => [
      { kind, reference: null },
      { kind, reference: "pinned-native-session" },
    ]),
  )(
    "uses shared start/resume for $kind with native reference $reference",
    async ({ kind, reference }) => {
      const session = new ReferenceHarnessSession(reference ?? "new-native-session");
      const driver = new FakeHarnessDriver(kind, () => session);
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = configuredRuntime({ environmentId, registry });
      const command = executeCommand(environmentId, kind);
      command.context.providerSessionStateLayout = "session";
      command.context.providerSessionReference = reference;
      const messages: RunnerOperationalReport[] = [];
      try {
        await reconcile(registry, command);
        await runtime.handleCommand(command, {
          send: async (message) => void messages.push(message),
        });
        await vi.waitFor(
          () =>
            expect(
              hasEvent(messages, "run.completed"),
              "The engine did not complete the session turn",
            ).toBe(true),
          { timeout: 2_000 },
        );
        expect(driver.resumedReferences).toEqual(reference ? [reference] : []);
        expect(driver.contexts).toHaveLength(1);
        expect(session.executions).toBe(1);
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: "runner.session-bound",
            providerSessionReference: reference ?? "new-native-session",
          }),
        );
      } finally {
        await runtime.close();
      }
    },
  );

  it.each([
    ["personal local-directory", testPersonalDeploymentShape],
    ["server local-directory", testDeploymentShape],
    ["server local-directory", testServerDeploymentShape],
  ] as const)("binds an exact resumed provider session on %s", async (_name, deploymentShape) => {
    const reference = "existing-provider-session";
    const session = new ReferenceHarnessSession(reference);
    const driver = new FakeHarnessDriver("test-driver", () => session);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ deploymentShape, environmentId, registry });
    const command = resumedExecuteCommand(executeCommand(environmentId), reference);
    const messages: RunnerOperationalReport[] = [];

    try {
      await reconcile(registry, command);
      await runtime.handleCommand(command, {
        send: async (message) => void messages.push(message),
      });
      await waitUntil(() => runtime.activeRunIds().length === 0);

      expect(driver.resumedReferences).toEqual([reference]);
      expect(session.executions).toBe(1);
      expect(messages).toContainEqual(
        expect.objectContaining({
          providerSessionReference: reference,
          type: "runner.session-bound",
        }),
      );
      expect(hasEvent(messages, "run.completed")).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it.each([
    ["personal local-directory", testPersonalDeploymentShape],
    ["server local-directory", testDeploymentShape],
    ["server local-directory", testServerDeploymentShape],
  ] as const)(
    "rejects a changed resumed provider session without executing on %s",
    async (_name, deploymentShape) => {
      const requested = "existing-provider-session";
      const session = new ReferenceHarnessSession("different-provider-session");
      const driver = new FakeHarnessDriver("test-driver", () => session);
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const logger = { error: vi.fn(), info: vi.fn() };
      const runtime = configuredRuntime({ deploymentShape, environmentId, logger, registry });
      const command = resumedExecuteCommand(executeCommand(environmentId), requested);
      const messages: RunnerOperationalReport[] = [];

      try {
        await reconcile(registry, command);
        await runtime.handleCommand(command, {
          send: async (message) => void messages.push(message),
        });
        await waitUntil(() => runtime.activeRunIds().length === 0);

        expect(driver.resumedReferences).toEqual([requested]);
        expect(session.executions).toBe(0);
        expect(session.stopped).toBe(true);
        expect(messages.some((message) => message.type === "runner.session-bound")).toBe(false);
        const failures = messages.filter(
          (message) => message.type === "runner.event" && message.event.type === "run.failed",
        );
        expect(failures).toHaveLength(1);
        const ownerMessage =
          "The reply failed. AI engine resumed a different provider session. Check the last action before trying again.";
        expect(failures[0]).toMatchObject({
          event: {
            data: { message: "AI engine resumed a different provider session", ownerMessage },
          },
        });
        // A failed Run leaves one line in the Runner's log, with nothing of its inputs.
        expect(logger.error.mock.calls.filter(([message]) => message === "run.failed")).toEqual([
          [
            "run.failed",
            {
              code: "runner_execution_error",
              detail: ownerMessage,
              driverKind: command.context.harness.driverKind,
              harnessInstanceId: command.context.harnessInstanceId,
              runId: command.context.runId,
              threadId: command.context.threadId,
            },
          ],
        ]);
      } finally {
        await runtime.close();
      }
    },
  );

  it("gives local Claude the shared local-authenticated, Opensteer-only runtime boundary", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "opensteer-claude-state-test-"));
    const stateRoot = join(temporaryRoot, "private", "harness-state");
    const claudeConfigDirectory = join(temporaryRoot, "existing-claude-login");
    const previousClaudeConfigDirectory = process.env.CLAUDE_CONFIG_DIR;
    const previousExtraCaCertificates = process.env.NODE_EXTRA_CA_CERTS;
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDirectory;
    process.env.NODE_EXTRA_CA_CERTS = "/control-ca/root.crt";
    const driver = new FakeHarnessDriver("claude", undefined, ["CLAUDE_CONFIG_DIR"]);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-claude-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname(stateRoot),
      privateStateDirectory: stateRoot,
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => ({
          instructions: undefined,
          path: "/runner/runs/claude/workspace",
        }),
      },
    });
    const command = executeCommand(environmentId, "claude");
    await reconcile(registry, command);
    const sink: RunnerMessageSink = { send: async () => undefined };
    try {
      await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(driver.context?.environment.OPENSTEER_RUNNER_STATE_DIR).toBeUndefined();
      expect(driver.context?.environment.CLAUDE_CONFIG_DIR).toBe(claudeConfigDirectory);
      expect(driver.context?.environment.NODE_EXTRA_CA_CERTS).toBe("/control-ca/root.crt");
    } finally {
      if (previousClaudeConfigDirectory === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDirectory;
      if (previousExtraCaCertificates === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
      else process.env.NODE_EXTRA_CA_CERTS = previousExtraCaCertificates;
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("excludes personal skills from a Run without personal context", async () => {
    const temporaryRoot = await realpath(
      await mkdtemp(join(tmpdir(), "opensteer-skill-scan-none-test-")),
    );
    const workspacePath = join(temporaryRoot, "workspace");
    const stateRoot = join(temporaryRoot, "private", "harness-state");
    await writeWorkspaceSkill(workspacePath, "release-notes");
    const driver = new FakeHarnessDriver("claude", () => new FakeHarnessSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-skill-scan-none-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      logger: { error: () => undefined, info: () => undefined },
      dataDirectory: dirname(stateRoot),
      privateStateDirectory: stateRoot,
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => ({ instructions: undefined, path: workspacePath }),
      },
    });
    const scans: unknown[] = [];
    runtime.observeAgentHomeSkills(async (_generation, scan) => {
      scans.push(scan);
    });
    try {
      const base = executeCommand(environmentId, "claude");
      base.context.agentTools.skills.push("opensteer:memory");
      const command = {
        ...base,
        workspace: {
          kind: "agent-home" as const,
          folder: { ...homeFolder(base), path: workspacePath },
        },
        context: { ...base.context, personalContext: false },
      };
      await reconcile(registry, command);
      await expect(
        runtime.handleCommand(command, { send: async () => undefined }),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      const skills = driver.context?.skills?.skills.map(({ fullName }) => fullName);
      expect(skills).toContain("opensteer:skills");
      expect(skills).not.toContain("opensteer:memory");
      expect(skills).not.toContain("opensteer:home-setup");
      // The Run had no Agent home, so nothing of it was read for the Home's skill catalog.
      expect(scans).toEqual([]);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it.each([false, true])("resolves skill layers with disabled=%s", async (disabled) => {
    const temporaryRoot = await realpath(
      await mkdtemp(join(tmpdir(), "opensteer-skill-layer-test-")),
    );
    const workspacePath = join(temporaryRoot, "workspace");
    const stateRoot = join(temporaryRoot, "private", "harness-state");
    await writeWorkspaceSkill(workspacePath, "release-notes");
    await writeWorkspaceSkill(workspacePath, "research");
    await writeWorkspaceSkill(workspacePath, "opensteer:plugins");
    class SkillMutatingSession extends FakeHarnessSession {
      override async execute(turn: HarnessRunInput): Promise<void> {
        // A known file mutation during execution must appear in the settled scan.
        await writeWorkspaceSkill(workspacePath, "after-run");
        await super.execute(turn);
      }
    }
    const driver = new FakeHarnessDriver("test-driver", () => new SkillMutatingSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const logged: string[] = [];
    const files = ["helper", "research"].map((name) => ({
      path: `skills/${name}/SKILL.md`,
      mode: 0o644,
      bytes: Buffer.from(name),
    }));
    const pluginDigest = pluginSnapshotDigest(files);
    const pluginRoot = await fetchPluginPackage({
      stateDirectory: stateRoot,
      digest: pluginDigest,
      fetchSnapshot: async () =>
        files.map(({ path, mode, bytes }) => ({
          path,
          mode,
          content: bytes.toString("base64"),
        })),
    });
    const runtime = runtimeWithLeaseGrants({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-skill-layer-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: testDeploymentShape,
      environmentId,
      harnesses: registry,
      logger: {
        error: () => undefined,
        info: (message) => void logged.push(message),
      },
      dataDirectory: dirname(stateRoot),
      privateStateDirectory: stateRoot,
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare: async () => ({
          instructions: "Workspace instructions",
          path: workspacePath,
        }),
      },
    });
    const reports: string[][] = [];
    runtime.observeAgentHomeSkills(async (_generation, scan) => {
      reports.push(scan?.metadata.map((skill) => skill.fullName) ?? []);
    });
    const sink: RunnerMessageSink = { send: async () => undefined };
    try {
      const command = executeCommand(environmentId);
      command.workspace = {
        kind: "agent-home",
        folder: { ...homeFolder(command), path: workspacePath },
      };
      command.context.plugins.versions = [
        { digest: pluginDigest, name: "example", pluginId: "example" },
      ];
      if (disabled)
        command.context.plugins.skillPolicy = {
          revision: 1,
          disabledFullNames: ["research"],
        };
      await reconcile(registry, command);
      await expect(runtime.handleCommand(command, sink)).resolves.toEqual({
        status: "accepted",
      });
      await waitUntil(() => runtime.activeRunIds().length === 0);

      expect(driver.context?.platformGuide).toBe(command.context.agentTools.instructions);
      expect(driver.context?.agentTools.tools).toEqual(command.context.agentTools.tools);
      expect(reports).toEqual([
        ["release-notes", "research"],
        ["after-run", "release-notes", "research"],
      ]);
      expect(driver.context?.providerState.privateStateRoot).toBe(dirname(stateRoot));
      expect(driver.context?.skills?.skills).toEqual(
        [
          {
            plugin: "opensteer",
            localName: "skills",
            fullName: "opensteer:skills",
            path: "/runner/agent-skills/skills/skills",
          },
          {
            plugin: "opensteer",
            localName: "plugins",
            fullName: "opensteer:plugins",
            path: "/runner/agent-skills/skills/plugins",
          },
          {
            plugin: "opensteer",
            localName: "computer-use",
            fullName: "opensteer:computer-use",
            path: "/runner/agent-skills/skills/computer-use",
          },
          {
            plugin: "opensteer",
            localName: "browser",
            fullName: "opensteer:browser",
            path: "/runner/agent-skills/skills/browser",
          },
          {
            plugin: "opensteer",
            localName: "computers",
            fullName: "opensteer:computers",
            path: "/runner/agent-skills/skills/computers",
          },
          {
            plugin: "opensteer",
            localName: "automations",
            fullName: "opensteer:automations",
            path: "/runner/agent-skills/skills/automations",
          },
          {
            plugin: "opensteer",
            localName: "home-setup",
            fullName: "opensteer:home-setup",
            path: "/runner/agent-skills/skills/home-setup",
          },
          {
            plugin: "example",
            localName: "helper",
            fullName: "example:helper",
            path: join(pluginRoot, "skills", "helper"),
          },
          {
            plugin: "example",
            localName: "research",
            fullName: "example:research",
            path: join(pluginRoot, "skills", "research"),
          },
          {
            plugin: null,
            localName: "release-notes",
            fullName: "release-notes",
            path: join(workspacePath, "skills", "release-notes"),
          },
          {
            plugin: null,
            localName: "research",
            fullName: "research",
            path: join(workspacePath, "skills", "research"),
          },
        ].filter((skill) => !disabled || skill.fullName !== "research"),
      );
      expect(logged).toEqual([
        "Agent home skill opensteer:plugins was skipped: the directory name is not a valid skill name",
      ]);
    } finally {
      await runtime.close();
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("routes approval and structured input resolutions to the active harness session", async () => {
    const driver = new FakeHarnessDriver(
      "interactive-driver",
      (context) => new InteractiveHarnessSession(context),
    );
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      registry,
    });
    const execute = executeCommand(environmentId, "interactive-driver");
    await reconcile(registry, execute);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    try {
      await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => hasEvent(messages, "request.opened"));
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: createId("command"),
            correlationId: CorrelationIdSchema.parse("approval-test"),
            environmentId,
            requestId: testApprovalRequestId,
            response: { kind: "choice", optionId: "allow" },
            runId: execute.context.runId,
            type: "request.resolve",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => eventCount(messages, "request.opened") === 2);
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: createId("command"),
            correlationId: CorrelationIdSchema.parse("input-test"),
            environmentId,
            requestId: testInputRequestId,
            response: { answers: { confirmation: ["yes"] }, kind: "form" },
            runId: execute.context.runId,
            type: "request.resolve",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(
        messages.flatMap((message) =>
          message.type === "runner.event" ? [message.event.type] : [],
        ),
      ).toEqual(["run.started", "request.opened", "request.opened", "run.completed"]);
    } finally {
      await runtime.close();
    }
  });

  it("restores a pending Request so a person can retry after a bad_request answer rejection", async () => {
    const driver = new FakeHarnessDriver("interactive-driver", (context) => {
      const session = new InteractiveHarnessSession(context);
      const originalResolve = session.resolveRequest.bind(session);
      session.resolveRequest = async (requestId, response) => {
        if (
          requestId === testInputRequestId &&
          response.kind === "form" &&
          response.answers.confirmation?.[0] !== "5"
        ) {
          throw new OpensteerError({
            code: "bad_request",
            message: "Expected an integer between 0 and 10",
          });
        }
        return originalResolve(requestId, response);
      };
      return session;
    });
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, "interactive-driver");
    await reconcile(registry, execute);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    try {
      await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => hasEvent(messages, "request.opened"));
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: createId("command"),
            correlationId: CorrelationIdSchema.parse("approval-retry-test"),
            environmentId,
            requestId: testApprovalRequestId,
            response: { kind: "choice", optionId: "allow" },
            runId: execute.context.runId,
            type: "request.resolve",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => eventCount(messages, "request.opened") === 2);

      // Invalid answer is rejected as bad_message without consuming the pending Request.
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: createId("command"),
            correlationId: CorrelationIdSchema.parse("input-bad"),
            environmentId,
            requestId: testInputRequestId,
            response: { answers: { confirmation: ["abc"] }, kind: "form" },
            runId: execute.context.runId,
            type: "request.resolve",
          }),
          sink,
        ),
      ).resolves.toEqual({
        error: {
          code: "bad_message",
          message: "Expected an integer between 0 and 10",
          retryable: false,
        },
        status: "rejected",
      });

      // A corrected retry succeeds and lets the Run complete.
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId: createId("command"),
            correlationId: CorrelationIdSchema.parse("input-good"),
            environmentId,
            requestId: testInputRequestId,
            response: { answers: { confirmation: ["5"] }, kind: "form" },
            runId: execute.context.runId,
            type: "request.resolve",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(
        messages.flatMap((message) =>
          message.type === "runner.event" ? [message.event.type] : [],
        ),
      ).toEqual(["run.started", "request.opened", "request.opened", "run.completed"]);
    } finally {
      await runtime.close();
    }
  });

  it("lets Stop win after a Request answer is admitted and before it reaches the engine", async () => {
    const resolveRequest = vi.fn(async () => undefined);
    const driver = new FakeHarnessDriver("interactive-driver", (context) => {
      const session = new InteractiveHarnessSession(context);
      session.resolveRequest = resolveRequest;
      return session;
    });
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const execute = executeCommand(environmentId, "interactive-driver");
    await reconcile(registry, execute);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const { runId, threadId, bindingGeneration } = execute.context;
    try {
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(messages, "request.opened"));
      const command = RunnerCommandSchema.parse({
        type: "request.resolve",
        commandId: createId("command"),
        correlationId: CorrelationIdSchema.parse("response-before-stop"),
        environmentId,
        bindingGeneration,
        runId,
        requestId: testApprovalRequestId,
        response: { kind: "choice", optionId: "allow" },
      });
      vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
      const answer = runtime.handleCommand(command, sink);
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      expect(resolveRequest).not.toHaveBeenCalled();
      const stop = {
        type: "run.interrupt",
        commandId: createId("command"),
        correlationId: CorrelationIdSchema.parse("stop-before-engine"),
        environmentId,
        bindingGeneration,
        runId,
        threadId,
      } as const;
      runtime.fenceRequestAnswers(runId, stop);
      await vi.runOnlyPendingTimersAsync();
      await expect(answer).resolves.toMatchObject({ status: "rejected" });
      expect(resolveRequest).not.toHaveBeenCalled();
      await expect(runtime.handleCommand(stop, sink)).resolves.toEqual({ status: "accepted" });
    } finally {
      vi.useRealTimers();
      await runtime.close();
    }
  });

  it.each([
    { limit: "count", count: 10_100, text: "" },
    { limit: "bytes", count: 270, text: "x".repeat(260_000) },
  ])(
    "delivers every durable event beyond the former Run event $limit limit",
    async ({ count, text }) => {
      const registry = new HarnessRegistry();
      registry.registerDriver(
        new FakeHarnessDriver("flood-driver", () => new FloodHarnessSession(count, text)),
      );
      const environmentId = createId("environment");
      const runtime = configuredRuntime({ environmentId, registry });
      const execute = executeCommand(environmentId, "flood-driver");
      const events: Pick<RunnerEvent, "ordinal" | "type">[] = [];
      try {
        await reconcile(registry, execute);
        await runtime.handleCommand(execute, {
          send: async (message) => {
            if (message.type !== "runner.event") return;
            const { ordinal, type } = message.event;
            events.push({ ordinal, type });
            runtime.acknowledge([
              {
                runId: execute.context.runId,
                sessionBound: true,
                throughOrdinal: ordinal,
              },
            ]);
          },
        });
        await waitUntil(() => events.at(-1)?.type === "run.completed");
        expect(events.map(({ ordinal }) => ordinal)).toEqual(
          Array.from({ length: count + 3 }, (_, ordinal) => ordinal),
        );
        expect(events.slice(-2).map(({ type }) => type)).toEqual(["run.usage", "run.completed"]);
      } finally {
        await runtime.close();
      }
    },
  );

  it.each(["runner.live", "run.phase"])(
    "finishes consuming durable events while %s delivery is blocked",
    async (blockedType) => {
      const fixture = await journalRuntime();
      const { runtime, execute, session, directory } = fixture;
      const blocked = deferred<void>();
      const sendStarted = deferred<void>();
      const messages: RunnerOperationalReport[] = [];
      try {
        await runtime.handleCommand(execute, {
          send: async (message) => {
            const type = message.type === "runner.event" ? message.event.type : message.type;
            if (type === blockedType) {
              sendStarted.resolve();
              await blocked.promise;
            }
            messages.push(message);
          },
        });
        await waitUntil(() => hasEvent(messages, "run.started"));
        session.publish({ type: "assistant.delta", data: { text: "Working" } });
        session.publish({ type: "run.phase", data: { phase: "turn" } });
        await sendStarted.promise;
        session.publish({ type: "run.completed", data: { status: "completed" } });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        expect(runtime.executionLeaseRunIds()).toEqual([execute.context.runId]);
        expect(runtime.settledRunEvent(execute.context.runId)).toMatchObject({
          type: "run.completed",
          ordinal: 3,
        });
        expect(await readdir(directory)).toHaveLength(1);
        expect(hasEvent(messages, "run.phase")).toBe(false);
        blocked.resolve();
        await waitUntil(() => hasEvent(messages, "run.completed"));
        expect(
          messages.map((message) =>
            message.type === "runner.event" ? message.event.type : message.type,
          ),
        ).toEqual([
          "runner.session-bound",
          "run.started",
          "runner.live",
          "run.phase",
          "assistant.message",
          "run.completed",
        ]);
      } finally {
        blocked.resolve();
        await fixture.close();
      }
    },
  );

  it("reattaches a settled disk journal at the Host's partial ack while the old send is still pending", async () => {
    const fixture = await journalRuntime();
    const { runtime, execute, session, directory } = fixture;
    const oldSend = deferred<void>();
    const enteredOldSend = deferred<void>();
    const first: RunnerMessageSink = {
      send: async (message) => {
        if (message.type === "runner.event" && message.event.ordinal === 1) {
          enteredOldSend.resolve();
          await oldSend.promise;
        }
      },
    };
    const events: RunnerEvent[] = [];
    try {
      await runtime.handleCommand(execute, first);
      await waitUntil(() => runtime.attachInventory()[0]?.nextOrdinal === 1);
      session.publish({ type: "run.phase", data: { phase: "turn" } });
      await enteredOldSend.promise;
      await runtime.connectionLost(first);
      session.publish({ type: "run.status", data: { status: "running" } });
      session.publish({ type: "run.usage", data: { inputTokens: 10, outputTokens: 2 } });
      session.publish({ type: "run.completed", data: { status: "completed" } });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(runtime.attachInventory()).toEqual([
        expect.objectContaining({ nextOrdinal: 5, terminal: true }),
      ]);
      const [file] = await readdir(directory);
      const stored = (await readFile(join(directory, file!), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as RunnerEvent);
      expect(stored.map(({ ordinal }) => ordinal)).toEqual([0, 1, 2, 3, 4]);

      await runtime.attach(
        {
          ...testConnectionFence,
          leaseMs: execute.context.executionLeaseMs,
          results: [{ nextOrdinal: 1, runId: execute.context.runId, status: "attached" }],
          type: "host.executions.attached",
        },
        {
          send: async (message) => {
            if (message.type === "runner.event") events.push(message.event);
          },
        },
      );
      await waitUntil(() => events.length === stored.length - 1);
      expect(events).toEqual(stored.slice(1));
      oldSend.resolve();
      runtime.acknowledge([
        {
          runId: execute.context.runId,
          sessionBound: true,
          throughOrdinal: events.at(-1)!.ordinal,
        },
      ]);
      await waitUntil(() => runtime.attachInventory().length === 0);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      oldSend.resolve();
      await fixture.close();
    }
  });

  it.each([
    { stop: "interrupt", blockedAt: "socket write" },
    { stop: "revoke", blockedAt: "socket write" },
    { stop: "interrupt", blockedAt: "attach ACK" },
    { stop: "revoke", blockedAt: "attach ACK" },
  ])(
    "cuts off local Run access on $stop while the $blockedAt is blocked",
    async ({ stop, blockedAt }) => {
      const fixture = await journalRuntime();
      const { runtime, execute, session } = fixture;
      const { runId, environmentId, threadId, bindingGeneration } = execute.context;
      const revokeProxy = vi.spyOn(CredentialProxy.prototype, "revoke");
      const releaseEngineStop = deferred<void>();
      const stopSession = session.stop.bind(session);
      vi.spyOn(session, "stop").mockImplementation(async () => {
        await releaseEngineStop.promise;
        await stopSession();
      });
      const online: RunnerOperationalReport[] = [];
      const first: RunnerMessageSink = { send: async (message) => void online.push(message) };
      const blocked = deferred<void>();
      const replayStarted = deferred<void>();
      const blockReplay = async () => {
        replayStarted.resolve();
        await blocked.promise;
      };
      const sink = new CausallyOrderedRunnerSink({
        send: async (message) => {
          if (blockedAt === "socket write" && message.type === "runner.event") await blockReplay();
        },
      });
      const work = journalHostSession(runtime, sink, environmentId);
      try {
        await runtime.handleCommand(execute, first);
        await waitUntil(() => hasEvent(online, "run.started"));
        await runtime.connectionLost(first);
        if (blockedAt === "attach ACK") {
          const acknowledge = RunJournal.prototype.acknowledge;
          vi.spyOn(RunJournal.prototype, "acknowledge").mockImplementationOnce(async function (
            this: RunJournal,
            throughOrdinal,
          ) {
            await blockReplay();
            return acknowledge.call(this, throughOrdinal);
          });
        }
        await work.handle(fixture.attachAnswer(blockedAt === "attach ACK" ? 1 : 0));
        await replayStarted.promise;
        expect(runtime.localActivity()).toHaveLength(1);
        await work.handle(
          stop === "revoke"
            ? {
                ...testConnectionFence,
                type: "host.runs.revoked",
                revocations: [{ runId, reason: "Revoked" }],
              }
            : {
                ...testConnectionFence,
                type: "host.command",
                command: {
                  type: "run.interrupt",
                  commandId: createId("command"),
                  correlationId: CorrelationIdSchema.parse("interrupt-during-replay"),
                  runId,
                  environmentId,
                  threadId,
                  bindingGeneration,
                },
              },
        );
        await waitUntil(() => runtime.localActivity().length === 0);
        expect(revokeProxy).toHaveBeenCalledTimes(1);
        expect(runtime.activeRunIds()).toEqual([runId]);
        if (blockedAt === "attach ACK") blocked.resolve();
        releaseEngineStop.resolve();
        await waitUntil(() => runtime.activeRunIds().length === 0);
      } finally {
        releaseEngineStop.resolve();
        blocked.resolve();
        await work.close();
        sink.close();
        await fixture.close();
      }
    },
  );

  it.each([
    { window: "event", options: { maxInFlightUnackedEvents: 2 }, sent: 2 },
    { window: "byte", options: { maxInFlightUnackedBytes: 1_000 }, sent: 1 },
    { window: "connection event", options: { maxConnectionInFlightEvents: 2 }, sent: 2 },
    { window: "connection byte", options: { maxConnectionInFlightBytes: 1_000 }, sent: 1 },
  ])("pauses replay at its $window window and resumes on an ACK", async ({ options, sent }) => {
    const fixture = await journalRuntime(undefined, options);
    const { runtime, execute, session } = fixture;
    const { runId, environmentId } = execute.context;
    const online: RunnerOperationalReport[] = [];
    const first: RunnerMessageSink = { send: async (message) => void online.push(message) };
    const messages: RunnerOperationalReport[] = [];
    const sink = new CausallyOrderedRunnerSink({
      send: async (message) => void messages.push(message),
    });
    const work = journalHostSession(runtime, sink, environmentId);
    const ordinals = () =>
      messages.flatMap((message) =>
        message.type === "runner.event" ? [message.event.ordinal] : [],
      );
    try {
      await runtime.handleCommand(execute, first);
      await waitUntil(() => hasEvent(online, "run.started"));
      await runtime.connectionLost(first);
      for (let index = 0; index < 4; index += 1) {
        session.publish({
          type: "assistant.message",
          data: {
            content: [{ type: "text", text: "x".repeat(350) }],
            messageId: createId("message"),
          },
        });
      }
      await waitUntil(() => runtime.attachInventory()[0]?.nextOrdinal === 5);
      await work.handle(fixture.attachAnswer(1));
      await waitUntil(() => ordinals().length >= sent);
      const heartbeat = {
        ...work.activity(),
        type: "runner.heartbeat",
        sentAt: new Date().toISOString(),
      } as const;
      await sink.send(heartbeat);
      expect(messages).toContainEqual(
        expect.objectContaining({ type: "runner.heartbeat", activeRunIds: [runId] }),
      );
      expect(ordinals()).toEqual(Array.from({ length: sent }, (_, index) => index + 1));
      await work.handle({
        ...testConnectionFence,
        type: "host.executions.acked",
        acks: [{ runId, sessionBound: true, throughOrdinal: 1 }],
      });
      await waitUntil(() => ordinals().length > sent);
      expect(ordinals()).toEqual(Array.from({ length: sent + 1 }, (_, index) => index + 1));
    } finally {
      await work.close();
      sink.close();
      await fixture.close();
    }
  });

  it("bounds replay across 32 Runs while leaving room for heartbeats on the socket", async () => {
    const root = await mkdtemp(join(testPrivateStateRoot, "replay-budget-"));
    const environmentId = createId("environment");
    const registry = new HarnessRegistry();
    const commands = Array.from({ length: 32 }, () => executeCommand(environmentId));
    const sessions = new Map(
      commands.map(({ context }) => [context.threadId, new HeldHarnessSession()]),
    );
    registry.registerDriver(
      new FakeHarnessDriver("test-driver", ({ threadId }) => sessions.get(threadId)!),
    );
    const runtime = configuredRuntime({
      environmentId,
      maxJournalMemoryBytes: 0,
      privateStateDirectory: root,
      registry,
    });
    const online: RunnerOperationalReport[] = [];
    const first: RunnerMessageSink = { send: async (message) => void online.push(message) };
    const received: RunnerOperationalReport[] = [];
    const releaseFirstWrite = deferred<void>();
    const socket = {
      bufferedAmount: 0,
      close: vi.fn(),
      readyState: WebSocket.OPEN,
      send: (frame: string, done: () => void) => {
        const message = JSON.parse(frame) as RunnerOperationalReport;
        received.push(message);
        // A Run reads its journal once its session report is written, and writes go one by one:
        // stall the socket only behind the last of those reports.
        const reported = received.filter(({ type }) => type === "runner.session-bound").length;
        if (message.type === "runner.event" && reported === commands.length)
          void releaseFirstWrite.promise.then(done);
        else done();
      },
    } as unknown as WebSocket;
    const ledger = new RunnerConnectionFenceLedger();
    ledger.adopt(testConnectionFence, new Date(Date.now() + 60_000).toISOString());
    const wire = new WebSocketMessageSink(socket, ledger);
    const sink = new CausallyOrderedRunnerSink(wire);
    const work = journalHostSession(runtime, sink, environmentId);
    const replayed = () =>
      received.flatMap((message) => (message.type === "runner.event" ? [message.event] : []));
    const read = RunJournal.prototype.getWithBytes;
    let diskReads = 0;
    vi.spyOn(RunJournal.prototype, "getWithBytes").mockImplementation(async function (
      this: RunJournal,
      ordinal,
    ) {
      const event = await read.call(this, ordinal);
      if (ordinal === 1) diskReads += 1;
      return event;
    });
    try {
      await reconcile(registry, ...commands);
      for (const command of commands)
        expect(await runtime.handleCommand(command, first)).toMatchObject({ status: "accepted" });
      await waitUntil(() => eventCount(online, "run.started") === commands.length);
      await runtime.connectionLost(first);
      for (const session of sessions.values()) {
        session.publish({
          type: "assistant.message",
          data: {
            content: [
              { type: "text", text: "x".repeat(150 * 1_024) },
              { type: "text", text: "y".repeat(150 * 1_024) },
            ],
            messageId: createId("message"),
          },
        });
      }
      await waitUntil(() =>
        runtime.attachInventory().every(({ nextOrdinal }) => nextOrdinal === 2),
      );
      await work.handle({
        ...testConnectionFence,
        type: "host.executions.attached",
        leaseMs: 60_000,
        results: commands.map(({ context }) => ({
          nextOrdinal: 1,
          runId: context.runId,
          status: "attached",
        })),
      });
      await waitUntil(() => diskReads === commands.length);
      expect(socket.close).not.toHaveBeenCalled();
      const heartbeat = sink.send({
        ...work.activity(),
        type: "runner.heartbeat",
        sentAt: new Date().toISOString(),
      });
      releaseFirstWrite.resolve();
      await heartbeat;
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "runner.heartbeat",
          activeRunIds: commands.map(({ context }) => context.runId),
        }),
      );
      expect(replayed()).toHaveLength(13); // 13 frames of 300 KiB fit in 4 MiB.
      let acknowledged = 0;
      for (const count of [13, 26, commands.length]) {
        await waitUntil(() => replayed().length >= count);
        const events = replayed();
        expect(events).toHaveLength(count);
        await work.handle({
          ...testConnectionFence,
          type: "host.executions.acked",
          acks: events.slice(acknowledged).map(({ runId, ordinal }) => ({
            runId,
            sessionBound: true,
            throughOrdinal: ordinal,
          })),
        });
        acknowledged = count;
      }
      expect(new Set(replayed().map(({ runId }) => runId))).toEqual(
        new Set(commands.map(({ context }) => context.runId)),
      );
      expect(socket.close).not.toHaveBeenCalled();
    } finally {
      releaseFirstWrite.resolve();
      sink.close();
      await work.close();
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["node.progress", "tool.delta", "idle"] as const)(
    "coalesces background activity checkpoints for %s",
    async (progress) => {
      const clock = new ManualClock(Date.now());
      const fixture = await journalRuntime(clock, { backgroundActivityCheckpointMs: 1_000 });
      const { runtime, execute, session } = fixture;
      const nodeId = createId("executionNode");
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
      const tick = async (milliseconds: number, text: string) => {
        clock.advanceBy(milliseconds);
        if (progress === "idle") return;
        session.publish(
          progress === "node.progress"
            ? { type: progress, data: { nodeId, text } }
            : { type: progress, data: { callId: "child-tool", text } },
        );
        await waitUntil(() =>
          messages.some(
            (message) =>
              message.type === "runner.live" &&
              message.progress.items.some((item) => item.text === text),
          ),
        );
      };
      const phases = () =>
        messages.flatMap((message) =>
          message.type === "runner.event" && message.event.type === "run.phase"
            ? [message.event.data.phase]
            : [],
        );
      try {
        await runtime.handleCommand(execute, sink);
        await waitUntil(() => hasEvent(messages, "run.started"));
        session.publish({ type: "run.phase", data: { phase: "background" } });
        await waitUntil(() => phases().length === 1);
        await tick(500, "Starting child work");
        expect(phases()).toEqual(["background"]);
        await tick(500, "Reading files");
        await tick(0, "Checking results");
        await tick(1_000, "Writing output");
        expect(phases()).toEqual(
          progress === "idle" ? ["background"] : ["background", "background", "background"],
        );
        session.publish({ type: "run.phase", data: { phase: "turn" } });
        await waitUntil(() => phases().at(-1) === "turn");
        await tick(1_000, "Finishing the turn");
        expect(phases().at(-1)).toBe("turn");
      } finally {
        await fixture.close();
      }
    },
  );

  it.each([false, true])(
    "retries a journal read error and hands off a Run with a permanently unreadable prefix (permanent: %s)",
    async (permanent) => {
      const fixture = await journalRuntime();
      const { runtime, execute, session, directory } = fixture;
      const { runId } = execute.context;
      const messages: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
      const stopEntered = deferred<void>();
      const releaseStop = deferred<void>();
      if (permanent) {
        const stop = session.stop.bind(session);
        vi.spyOn(session, "stop").mockImplementation(async () => {
          stopEntered.resolve();
          await releaseStop.promise;
          await stop();
        });
      }
      const get = RunJournal.prototype.getWithBytes;
      let failures = 0;
      const read = vi.spyOn(RunJournal.prototype, "getWithBytes").mockImplementation(function (
        this: RunJournal,
        ordinal,
      ) {
        if (ordinal === 1 && (permanent || failures === 0)) {
          failures += 1;
          return Promise.reject(new RunJournalError("read", new Error("Unreadable record")));
        }
        return get.call(this, ordinal);
      });
      try {
        await runtime.handleCommand(execute, sink);
        await waitUntil(() => hasEvent(messages, "run.started"));
        session.publish({ type: "run.phase", data: { phase: "background" } });
        await waitUntil(() => failures === 1);
        expect(runtime.executionLeaseRunIds()).toEqual([runId]);
        if (permanent) {
          await stopEntered.promise;
          expect(failures).toBe(3);
          expect(runtime.activeRunIds()).toEqual([runId]);
          expect(runtime.executionLeaseRunIds()).toEqual([]);
          expect(runtime.attachInventory()).toEqual([]);
          releaseStop.resolve();
          await waitUntil(() => runtime.activeRunIds().length === 0);
          await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]));
          expect(hasEvent(messages, "run.phase")).toBe(false);
        } else {
          await waitUntil(() => hasEvent(messages, "run.phase"));
          session.publish({ type: "run.completed", data: { status: "completed" } });
          await waitUntil(() => hasEvent(messages, "run.completed"));
          expect(failures).toBe(1);
        }
      } finally {
        releaseStop.resolve();
        read.mockRestore();
        await fixture.close();
      }
    },
  );

  it("retains a settled Run past 24 hours while its lease is renewed", async () => {
    const clock = new ManualClock(Date.now());
    const fixture = await journalRuntime(clock);
    const { runtime, execute, session, directory } = fixture;
    const { runId } = execute.context;
    const messages: RunnerOperationalReport[] = [];
    const first: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const blocked = deferred<void>();
    const replayStarted = deferred<void>();
    try {
      await runtime.handleCommand(execute, first);
      await waitUntil(() => hasEvent(messages, "run.started"));
      await runtime.connectionLost(first);
      session.publish({ type: "run.completed", data: { status: "completed" } });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      await runtime.attach(fixture.attachAnswer(1), {
        send: async (message) => {
          if (message.type !== "runner.event") return;
          replayStarted.resolve();
          await blocked.promise;
        },
      });
      await replayStarted.promise;
      for (let minute = 0; minute <= 24 * 60; minute += 1) {
        clock.advanceBy(60_000);
        grantRuntimeLease(runtime, execute, new Date(clock.now()).toISOString());
      }
      expect(runtime.executionLeaseRunIds()).toEqual([runId]);
      expect(runtime.settledRunEvent(runId)).toMatchObject({ type: "run.completed" });
      expect(await readdir(directory)).toHaveLength(1);
      blocked.resolve();
      runtime.acknowledge([{ runId, sessionBound: true, throughOrdinal: 1 }]);
      await waitUntil(() => runtime.executionLeaseRunIds().length === 0);
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]));
    } finally {
      blocked.resolve();
      await fixture.close();
    }
  });

  it("keeps terminal delivery open during shutdown until the Host acknowledges it", async () => {
    const fixture = await journalRuntime(undefined, { journalShutdownDrainMs: 2_000 });
    const { runtime, execute, session, directory } = fixture;
    const { runId } = execute.context;
    const outbound: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void outbound.push(message) };
    const drain = vi.spyOn(runtime, "drainTerminalJournals");
    let disconnected = false;
    let closing: Promise<void> | undefined;
    try {
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(outbound, "run.started"));
      session.publish({ type: "run.completed", data: { status: "completed" } });
      await waitUntil(
        () => runtime.activeRunIds().length === 0 && hasEvent(outbound, "run.completed"),
      );
      closing = runtime.close().then(() => {
        disconnected = true;
        return runtime.connectionLost(sink);
      });
      await waitUntil(() => drain.mock.calls.length === 1);
      expect(disconnected).toBe(false);
      expect(runtime.executionLeaseRunIds()).toEqual([]);
      expect(runtime.attachInventory().map((entry) => entry.runId)).toEqual([runId]);
      expect(await readdir(directory)).toHaveLength(1);
      runtime.acknowledge([{ runId, sessionBound: true, throughOrdinal: 1 }]);
      await withTimeout(closing, 1_000, {
        timeoutError: () => new Error("Shutdown did not finish after terminal ACK"),
      });
      expect(disconnected).toBe(true);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await closing;
      await fixture.close();
    }
  });

  it("keeps the connection open through a pending terminal spill and its ACK", async () => {
    const fixture = await journalRuntime(undefined, { journalShutdownDrainMs: 2_000 });
    const { runtime, execute, session, directory } = fixture;
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const writing = deferred<void>();
    const releaseWrite = deferred<void>();
    let drain: Promise<void> | undefined;
    let disconnected = false;
    try {
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(messages, "run.started"));
      const append = RunJournal.prototype.append;
      vi.spyOn(RunJournal.prototype, "append").mockImplementationOnce(async function (
        this: RunJournal,
        event,
      ) {
        expect(event.type).toBe("run.completed");
        writing.resolve();
        await releaseWrite.promise;
        await append.call(this, event);
      });
      session.publish({ type: "run.completed", data: { status: "completed" } });
      await writing.promise;
      // Match the daemon's order: keep the socket open for the drain before disconnect.
      drain = runtime.drainTerminalJournals().then(async () => {
        disconnected = true;
        await runtime.connectionLost(sink);
      });
      expect(await readdir(directory)).toHaveLength(1);
      expect(disconnected).toBe(false);
      expect(hasEvent(messages, "run.completed")).toBe(false);

      releaseWrite.resolve();
      await waitUntil(() => hasEvent(messages, "run.completed"));
      expect(disconnected).toBe(false);
      runtime.acknowledge([
        { runId: execute.context.runId, sessionBound: true, throughOrdinal: 1 },
      ]);
      await withTimeout(drain, 1_000, {
        timeoutError: () => new Error("Shutdown did not finish after the terminal ACK"),
      });
      expect(disconnected).toBe(true);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      releaseWrite.resolve();
      await drain;
      await fixture.close();
    }
  });

  it("keeps a disconnected spilling Run until its lease expires, then stops it locally", async () => {
    const clock = new ManualClock(Date.now());
    const fixture = await journalRuntime(clock);
    const { runtime, execute, session, directory } = fixture;
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    try {
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(messages, "run.started"));
      await runtime.connectionLost(sink);
      session.publish({ type: "run.phase", data: { phase: "turn" } });
      await waitUntil(() => runtime.attachInventory()[0]?.nextOrdinal === 2);
      expect(await readdir(directory)).toHaveLength(1);
      clock.advanceBy(execute.context.executionLeaseMs - 6_000);
      expect(runtime.localActivity()).toHaveLength(1);
      clock.advanceBy(6_000);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(runtime.settledRunEvent(execute.context.runId)).toMatchObject({
        ordinal: 2,
        type: "run.interrupted",
        data: { status: "interrupted", cause: "lease-lost" },
      });
      await runtime.close();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  it("disposes the spill when a Run is revoked", async () => {
    const fixture = await journalRuntime();
    const { runtime, execute, directory } = fixture;
    const messages: RunnerOperationalReport[] = [];
    try {
      await runtime.handleCommand(execute, {
        send: async (message) => void messages.push(message),
      });
      await waitUntil(() => hasEvent(messages, "run.started"));
      expect(await readdir(directory)).toHaveLength(1);
      runtime.revokeRuns([{ reason: "The Host revoked this Run", runId: execute.context.runId }]);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]));
      expect(hasEvent(messages, "run.interrupted")).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it("reports a journal write failure without taking down the Runner", async () => {
    const fixture = await journalRuntime();
    const { runtime, execute, directory } = fixture;
    const messages: RunnerOperationalReport[] = [];
    try {
      await writeFile(directory, "A file where the spill directory should be");
      await runtime.handleCommand(execute, {
        send: async (message) => void messages.push(message),
      });
      await waitUntil(
        () => runtime.activeRunIds().length === 0 && hasEvent(messages, "run.failed"),
      );
      expect(runtime.settledRunEvent(execute.context.runId)).toMatchObject({
        ordinal: 0,
        type: "run.failed",
        data: {
          code: "runner_journal_error",
          message: expect.stringContaining("The Runner could not write its Run event journal"),
        },
      });
    } finally {
      await fixture.close();
    }
  });

  it("flushes node progress before durable events and attributes child tool output", async () => {
    const nodeId = createId("executionNode");
    const script: HarnessEvent[] = [
      {
        type: "node.started",
        data: {
          nodeId,
          kind: "subagent",
          title: "Research",
          model: null,
          nativeRef: "child",
          sessionRef: null,
          originCallId: null,
          parentNodeId: null,
          prompt: null,
        },
      },
      { type: "node.progress", data: { nodeId, text: "Reading" } },
      { type: "node.progress", data: { nodeId, text: "Checking" } },
      {
        type: "tool.started",
        data: {
          nodeId,
          callId: "child-tool",
          tool: { namespace: "test", name: "read" },
          arguments: {},
        },
      },
      { type: "tool.delta", data: { callId: "child-tool", text: "Source" } },
      {
        type: "tool.completed",
        data: { nodeId, callId: "child-tool", output: { text: "Source" }, isError: false },
      },
      {
        type: "node.completed",
        data: { nodeId, status: "completed", result: "Answer", usage: null },
      },
    ];
    const registry = new HarnessRegistry();
    registry.registerDriver(
      new FakeHarnessDriver("node-progress-driver", () => new ScriptedHarnessSession(script)),
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const complete = Promise.withResolvers<void>();
    try {
      const execute = executeCommand(environmentId, "node-progress-driver");
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, {
        send: async (message) => {
          messages.push(message);
          if (message.type === "runner.event" && message.event.type === "run.completed")
            complete.resolve();
        },
      });
      await withTimeout(complete.promise, 5_000, {
        timeoutError: () => new Error("The scripted node Run never completed"),
      });
      const live = messages.flatMap((message) =>
        message.type === "runner.live" ? message.progress.items : [],
      );
      expect(live).toEqual([
        { nodeId, stream: "node", op: "replace", length: 8, text: "Checking" },
        { nodeId, stream: "tool", callId: "child-tool", op: "append", at: 0, text: "Source" },
      ]);
      const firstLive = messages.findIndex((message) => message.type === "runner.live");
      const toolStart = messages.findIndex(
        (message) => message.type === "runner.event" && message.event.type === "tool.started",
      );
      const lastLive = messages.findLastIndex((message) => message.type === "runner.live");
      const toolEnd = messages.findIndex(
        (message) => message.type === "runner.event" && message.event.type === "tool.completed",
      );
      expect(firstLive).toBeLessThan(toolStart);
      expect(lastLive).toBeLessThan(toolEnd);
      const events = messages.flatMap((message) =>
        message.type === "runner.event" ? [message.event] : [],
      );
      expect(events.map((event) => event.ordinal)).toEqual(events.map((_, index) => index));
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "node.started",
        "tool.started",
        "tool.completed",
        "node.completed",
        "run.completed",
      ]);
    } finally {
      await runtime.close();
    }
  });

  it(
    "bounds each tool's live deltas without dropping its authoritative completion",
    { timeout: 30_000 },
    async () => {
      const driver = new FakeHarnessDriver(
        "large-tool-output-driver",
        () => new LargeToolOutputHarnessSession(),
      );
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = configuredRuntime({ environmentId, registry });
      const messages: RunnerOperationalReport[] = [];
      try {
        const execute = executeCommand(environmentId, "large-tool-output-driver");
        await reconcile(registry, execute);
        await runtime.handleCommand(execute, {
          send: async (message) => void messages.push(message),
        });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        const events = messages.flatMap((message) =>
          message.type === "runner.event" ? [message.event] : [],
        );
        // Live text and durable events share one ordered connection, so a tool's
        // progress is read from the frames sent before and after its completion.
        const firstCompletion = messages.findIndex(
          (message) =>
            message.type === "runner.event" &&
            message.event.type === "tool.completed" &&
            message.event.data.callId === "call-1",
        );
        const liveToolText = (sent: readonly RunnerOperationalReport[]) =>
          sent
            .flatMap((message) =>
              message.type === "runner.live"
                ? message.progress.items.flatMap((item) =>
                    item.stream === "tool" && item.callId === "call-1" && item.op === "append"
                      ? [item.text]
                      : [],
                  )
                : [],
            )
            .join("");
        const firstLiveText = liveToolText(messages.slice(0, firstCompletion));

        expect(utf8ByteLength(firstLiveText)).toBeLessThanOrEqual(toolOutputTextMaxBytes);
        expect(firstLiveText).toContain("additional live output omitted");
        expect(firstLiveText).not.toContain("NEVER-EMITTED");
        expect(messages[firstCompletion]).toMatchObject({
          event: {
            data: { callId: "call-1", output: { text: "authoritative final output" } },
            type: "tool.completed",
          },
        });
        expect(liveToolText(messages.slice(firstCompletion + 1))).toBe("fresh lifecycle");
        expect(events.map(({ ordinal }) => ordinal)).toEqual(events.map((_, index) => index));
        expect(events.at(-1)?.type).toBe("run.completed");
      } finally {
        await runtime.close();
      }
    },
  );

  it("keeps an interrupted answer in the durable record even when it is long in bytes", async () => {
    const driver = new FakeHarnessDriver("hangul-driver", () => new HangulStreamHarnessSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    try {
      const execute = executeCommand(environmentId, "hangul-driver");
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => messages.some((message) => message.type === "runner.live"));
      const interruptId = createId("command");
      await runtime.handleCommand(
        RunnerCommandSchema.parse({
          commandId: interruptId,
          correlationId: CorrelationIdSchema.parse(interruptId),
          environmentId,
          runId: execute.context.runId,
          threadId: execute.context.threadId,
          type: "run.interrupt",
        }),
        sink,
      );
      await waitUntil(() => runtime.activeRunIds().length === 0);
      const types = messages.flatMap((message) =>
        message.type === "runner.event" ? [message.event.type] : [],
      );
      // 120,000 Hangul characters are 360 KB of UTF-8, past a message's durable
      // limit; the answer is kept, cut to fit, rather than lost with no record.
      expect(types).toContain("assistant.message");
      expect(types.indexOf("assistant.message")).toBeLessThan(types.indexOf("run.interrupted"));
    } finally {
      await runtime.close();
    }
  });

  it("records an interrupted answer as well-formed text however its tail was cut", async () => {
    const driver = new FakeHarnessDriver("emoji-driver", () => new EmojiStreamHarnessSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    try {
      const execute = executeCommand(environmentId, "emoji-driver");
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => messages.some((message) => message.type === "runner.live"));
      const interruptId = createId("command");
      await runtime.handleCommand(
        RunnerCommandSchema.parse({
          commandId: interruptId,
          correlationId: CorrelationIdSchema.parse(interruptId),
          environmentId,
          runId: execute.context.runId,
          threadId: execute.context.threadId,
          type: "run.interrupt",
        }),
        sink,
      );
      await waitUntil(() => runtime.activeRunIds().length === 0);
      // PostgreSQL refuses half of a surrogate pair, so no durable text may hold one.
      const recorded = messages.flatMap((message) =>
        message.type === "runner.event" && message.event.type === "assistant.message"
          ? message.event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
          : [],
      );
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.isWellFormed()).toBe(true);
      const streamed = messages.flatMap((message) =>
        message.type === "runner.live" ? message.progress.items.map((item) => item.text) : [],
      );
      expect(streamed.every((text) => text.isWellFormed())).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it("completes a Run whose engine reports a reasoning block too long for one event", async () => {
    const driver = new FakeHarnessDriver(
      "long-reasoning-driver",
      () => new ReasoningHarnessSession(),
    );
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    try {
      const execute = executeCommand(environmentId, "long-reasoning-driver");
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, {
        send: async (message) => void messages.push(message),
      });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      const events = messages.flatMap((message) =>
        message.type === "runner.event" ? [message.event] : [],
      );
      expect(events.at(-1)?.type).toBe("run.completed");
      const reasoning = events.find((event) => event.type === "reasoning.completed");
      expect(reasoning).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(reasoning), "utf8")).toBeLessThanOrEqual(
        pendingAgentEventMaxSerializedBytes,
      );
    } finally {
      await runtime.close();
    }
  });

  it("keeps a finished thought for what follows while nobody reads, and not for long", async () => {
    const thoughts = ["alone", "read", "asleep"] as const;
    const gates = new Map(thoughts.map((name) => [name, Promise.withResolvers<void>()]));
    const ended = Promise.withResolvers<void>();
    const driver = new FakeHarnessDriver("thinking-driver", () => {
      return new ReasoningHarnessSession(async (publishEvent) => {
        for (const name of thoughts) {
          await gates.get(name)!.promise;
          publishEvent({ data: { blockId: name, text: name }, type: "reasoning.completed" });
        }
        await ended.promise;
      });
    });
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const told = () =>
      messages.flatMap((message) =>
        message.type === "runner.event" && message.event.type === "reasoning.completed"
          ? [message.event.data.text]
          : [],
      );
    const execute = executeCommand(environmentId, "thinking-driver");
    try {
      runtime.setLiveReaders(new Set());
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, {
        send: async (message) => void messages.push(message),
      });
      await waitUntil(() =>
        messages.some(
          (message) => message.type === "runner.event" && message.event.type === "run.started",
        ),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      gates.get("alone")!.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(thoughtHoldMs - 1);
      expect(told()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitUntil(() => told().length === 1);
      expect(told()).toEqual(["alone"]);
      expect(vi.getTimerCount()).toBe(0);
      // Somebody opens the task: what is held is told at once.
      runtime.setLiveReaders(new Set([execute.context.runId]));
      gates.get("read")!.resolve();
      await vi.waitUntil(() => told().length === 2);
      expect(told()).toEqual(["alone", "read"]);
      // Nobody reads any more, and the computer is about to sleep.
      runtime.setLiveReaders(new Set());
      gates.get("asleep")!.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(told()).toEqual(["alone", "read"]);
      await runtime.reportHeld();
      expect(told()).toEqual(["alone", "read", "asleep"]);
    } finally {
      vi.useRealTimers();
      for (const gate of gates.values()) gate.resolve();
      ended.resolve();
      await runtime.close();
    }
  });

  /*
   * What an engine reports is fitted to the durable limits before it leaves:
   * - one text part longer than a part may be (256 Ki units) though small in bytes;
   * - many parts whose JSON structure is what pushes the whole past its bytes;
   * - an interrupted answer long in units, not bytes;
   * - reasoning cut for length, which must say it was cut.
   * Each would otherwise fail validation, and with it the whole Run.
   */
  it("fits whatever an engine reports to the durable limits and says what it cut", async () => {
    const reported: HarnessEvent[] = [
      {
        data: {
          content: [{ text: "a".repeat(300_000), type: "text" }],
          messageId: createId("message"),
        },
        type: "assistant.message",
      },
      {
        data: {
          messageId: createId("message"),
          content: Array.from({ length: 64 }, () => ({
            text: "b".repeat(6_000),
            type: "text" as const,
          })),
        },
        type: "assistant.message",
      },
      { data: { blockId: "thinking-1", text: "c".repeat(310_000) }, type: "reasoning.completed" },
    ];
    const events = await eventsOfScriptedRun(new ScriptedHarnessSession(reported));
    expect(events.at(-1)?.type).toBe("run.completed");
    const messages = events.filter((event) => event.type === "assistant.message");
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(() => MessageContentSchema.parse(message.data.content)).not.toThrow();
    }
    expect(messages[0]!.data.content[0]).toMatchObject({ text: expect.stringMatching(/…$/) });
    const reasoning = events.find((event) => event.type === "reasoning.completed");
    expect(reasoning?.data.text).toMatch(/…$/);
    for (const event of events) expect(() => PendingAgentEventSchema.parse(event)).not.toThrow();
  });

  describe("durable engine event fitting edge cases", () => {
    /*
     * Fitting can fail by counting UTF-16/raw text instead of escaped JSON bytes;
     * cutting short routing/path siblings along with a huge command; flattening
     * nested edits unnecessarily or losing keys; splitting UTF-8 characters or
     * retaining lone surrogates; keeping bulk row/object structure too broad for
     * the budget; failing to fall back for broad top-level records/arrays;
     * changing already-small JSON values; taking too long on multi-MiB inputs;
     * dropping a restated call; rejecting oversized approval titles/details or
     * form prompts, or breaking their resolution; and dropping a terminal error
     * (engine-reported or Runner-generated) instead of fitting its message.
     */
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const command = `python HEAD:${"x".repeat(1_024 * 1_024)}:TAIL`;
    const operation = `google-sheets.spreadsheets.values.batchUpdate.${"a".repeat(82)}`;
    const bulk = {
      spreadsheetId: "x",
      values: Array.from({ length: 5_000 }, (_, row) => [`row-${row}`, "short", "cell"]),
    };
    const unicode = `HEAD 漢😀\ud800:${"漢字😀".repeat(30_000)}:末尾😀 TAIL`;
    const escaped = `HEAD:${'"\\\n\u0001'.repeat(50_000)}:TAIL`;
    const edits = Array.from({ length: 40 }, () => ({
      old_string: `OLD:${"o".repeat(20_000)}:END-OLD`,
      new_string: `NEW:${"n".repeat(20_000)}:END-NEW`,
    }));
    const broadRecord = Object.fromEntries(
      Array.from({ length: 30_000 }, (_, index) => [`key-${index}`, index]),
    );
    const broadArray = Array.from({ length: 100_000 }, (_, index) => index);
    const eightMiB = `HEAD:${"x".repeat(8 * 1_024 * 1_024)}:TAIL`;
    const longRows = Array.from({ length: 1_000 }, (_, row) => `row-${row}:${"r".repeat(2_000)}`);

    function expectCut(value: unknown, original: string): void {
      const text = z.string().parse(value);
      const match = /^(.*?)\n… (\d+) bytes omitted …\n(.*?)$/s.exec(text);
      expect(match).not.toBeNull();
      const [, head, omitted, tail] = match!;
      expect(head!.length).toBeGreaterThan(0);
      expect(tail!.length).toBeGreaterThan(0);
      expect(original.toWellFormed().startsWith(head!)).toBe(true);
      expect(original.toWellFormed().endsWith(tail!)).toBe(true);
      expect(Number(omitted)).toBeGreaterThan(0);
      expect(Number(omitted)).toBe(
        utf8ByteLength(original) - utf8ByteLength(head!) - utf8ByteLength(tail!),
      );
      expect(text.isWellFormed()).toBe(true);
    }

    function expectDurableRun(
      events: Awaited<ReturnType<typeof eventsOfScriptedRun>>,
      terminal: "run.completed" | "run.failed" = "run.completed",
    ): void {
      expect(events.at(-1)?.type).toBe(terminal);
      expect(events.filter((event) => event.type === terminal)).toHaveLength(1);
      for (const event of events) {
        expect(() => PendingAgentEventSchema.parse(event)).not.toThrow();
        expect(bytes(event)).toBeLessThanOrEqual(pendingAgentEventMaxSerializedBytes);
      }
    }

    const cases: {
      readonly name: string;
      readonly arguments: unknown;
      readonly check: (value: unknown) => void;
      readonly integration?: true;
      readonly restated?: true;
      readonly timed?: true;
    }[] = [
      {
        name: "one MiB command preserves short siblings",
        arguments: { command, cwd: "/workspace", path: "/workspace/main.py" },
        check: (value) => {
          const fitted = z
            .object({ command: z.string(), cwd: z.string(), path: z.string() })
            .parse(value);
          expect(fitted.cwd).toBe("/workspace");
          expect(fitted.path).toBe("/workspace/main.py");
          expectCut(fitted.command, command);
        },
      },
      {
        name: "forty medium edits retain their nested shape",
        arguments: { file_path: "/workspace/main.ts", edits },
        check: (value) => {
          const fitted = z
            .object({
              file_path: z.string(),
              edits: z.array(z.strictObject({ old_string: z.string(), new_string: z.string() })),
            })
            .parse(value);
          expect(fitted.file_path).toBe("/workspace/main.ts");
          expect(fitted.edits).toHaveLength(edits.length);
          for (const [index, edit] of fitted.edits.entries()) {
            expectCut(edit.old_string, edits[index]!.old_string);
            expectCut(edit.new_string, edits[index]!.new_string);
          }
          expect(
            new Set(
              fitted.edits.flatMap((edit) => [edit.old_string.length, edit.new_string.length]),
            ).size,
          ).toBe(1);
        },
      },
      {
        name: "escaped text respects serialized JSON bytes",
        arguments: { command: escaped },
        check: (value) =>
          expectCut(z.object({ command: z.string() }).parse(value).command, escaped),
      },
      {
        name: "CJK emoji and a lone surrogate remain well formed",
        arguments: { command: unicode },
        check: (value) =>
          expectCut(z.object({ command: z.string() }).parse(value).command, unicode),
      },
      {
        name: "bulk integration preserves its 128 character operation",
        arguments: { operation, arguments: bulk },
        integration: true,
        check: (value) => {
          expect(operation).toHaveLength(128);
          const fitted = z.object({ operation: z.string(), arguments: z.string() }).parse(value);
          expect(fitted.operation).toBe(operation);
          expectCut(fitted.arguments, JSON.stringify(bulk));
        },
      },
      ...[
        { name: "thirty thousand top-level keys", arguments: broadRecord },
        { name: "one hundred thousand top-level numbers", arguments: broadArray },
      ].map((testCase) => ({
        ...testCase,
        check: (value: unknown) => expectCut(value, JSON.stringify(testCase.arguments)),
      })),
      ...[
        {
          name: "object",
          arguments: { command: "pwd", cwd: "/workspace", nested: { enabled: true } },
        },
        { name: "string", arguments: "pwd" },
        { name: "number", arguments: 42 },
        { name: "null", arguments: null },
        { name: "array", arguments: ["short", 42, null, { path: "/workspace" }] },
        { name: "empty object", arguments: {} },
      ].map((testCase) => ({
        ...testCase,
        name: `already fitting ${testCase.name} stays unchanged`,
        check: (value: unknown) => expect(value).toEqual(testCase.arguments),
      })),
      {
        name: "eight MiB command fits within five seconds",
        arguments: { command: eightMiB, cwd: "/workspace", path: "main.py" },
        timed: true,
        check: (value) => {
          const fitted = z
            .object({ command: z.string(), cwd: z.string(), path: z.string() })
            .parse(value);
          expect(fitted.cwd).toBe("/workspace");
          expect(fitted.path).toBe("main.py");
          expectCut(fitted.command, eightMiB);
        },
      },
      {
        name: "many long rows never cut a short operation",
        arguments: { operation, arguments: { rows: longRows } },
        integration: true,
        check: (value) => {
          const fitted = z.object({ operation: z.string(), arguments: z.string() }).parse(value);
          expect(fitted.operation).toBe(operation);
          expectCut(fitted.arguments, JSON.stringify({ rows: longRows }));
        },
      },
      {
        name: "restated call records both the empty and huge input",
        arguments: { command, cwd: "/workspace" },
        restated: true,
        check: (value) => {
          const fitted = z.object({ command: z.string(), cwd: z.string() }).parse(value);
          expect(fitted.cwd).toBe("/workspace");
          expectCut(fitted.command, command);
        },
      },
    ];

    it.each(cases)("fits tool arguments: $name", async (testCase) => {
      const tool = testCase.integration
        ? { namespace: "opensteer.integrations", name: "plugin_call" }
        : { namespace: "test", name: "shell" };
      const started = (args: unknown): HarnessEvent => ({
        data: { arguments: args, callId: "same-call", tool },
        type: "tool.started",
      });
      const script = [...(testCase.restated ? [started({})] : []), started(testCase.arguments)];
      const start = performance.now();
      const events = await eventsOfScriptedRun(new ScriptedHarnessSession(script));
      const elapsedMs = performance.now() - start;
      if (testCase.timed) {
        console.info(`8 MiB scripted Runner Run: ${elapsedMs.toFixed(1)} ms`);
        expect(elapsedMs).toBeLessThan(5_000);
      }
      expectDurableRun(events);
      const calls = events.filter((event) => event.type === "tool.started");
      expect(calls).toHaveLength(script.length);
      if (testCase.restated) expect(calls[0]!.data.arguments).toEqual({});
      for (const call of calls) {
        expect(call.data.callId).toBe("same-call");
        expect(call.data.tool).toEqual(tool);
        expect(bytes(call.data.arguments)).toBeLessThanOrEqual(toolArgumentsMaxSerializedBytes);
      }
      testCase.check(calls.at(-1)!.data.arguments);
    });

    it("records subagent titles and messages within their durable bounds", async () => {
      const title = "😀".repeat(121);
      const renamed = "🙂".repeat(121);
      const reported: HarnessEvent[] = [];
      const nodes = new SubagentNodes((event) => void reported.push(event));
      nodes.open("child", { title });
      nodes.message("child", "\u0001".repeat(100_000));
      nodes.update("child", { title: renamed });
      nodes.complete("child", "completed");
      const events = await eventsOfScriptedRun(new ScriptedHarnessSession(reported));
      expectDurableRun(events);
      const titles = events.flatMap((event) =>
        event.type === "node.started" || event.type === "node.updated"
          ? [event.data.title ?? ""]
          : [],
      );
      expect(titles).toEqual([title.slice(0, 240), renamed.slice(0, 240)]);
      expect(titles.every((shown) => shown.isWellFormed())).toBe(true);
      const message = events.find((event) => event.type === "node.message");
      expect(message?.data.text.length).toBeLessThan(100_000);
      expect(message?.data.text.endsWith("…")).toBe(true);
    });

    it("resolves fitted approvals and forms and records engine and Runner failures", async () => {
      const detail = `COMMAND-HEAD:${"c".repeat(300_000)}:COMMAND-TAIL`;
      const prompt = `PROMPT-HEAD:${"p".repeat(50_000)}:PROMPT-TAIL`;
      const title = "T".repeat(400);
      const label = "L".repeat(200);
      const choiceText = `CHOICE-HEAD:${"d".repeat(3_000)}:CHOICE-TAIL`;
      const base: PendingRequest = {
        callId: "approval-call",
        cancellationReason: null,
        createdAt: new Date().toISOString(),
        id: createId("request"),
        kind: "harness.approval",
        mode: "live",
        originatingOccurrenceId: null,
        originatingRunId: createId("run"),
        originatingThreadId: createId("thread"),

        payload: { kind: "harness.approval" },
        presentation: {
          detail,
          kind: "choice",
          options: [
            { hint: "allow-once", id: "allow", label: "Allow" },
            { description: choiceText, hint: "other", id: "explain", label },
          ],
          title,
        },
        requestedBy: createId("user"),
        requiredActor: "requester",
        resolvedAt: null,
        resolvedBy: null,
        response: null,
        status: "pending",
      };
      const form: PendingRequest = {
        ...base,
        callId: "input-call",
        id: createId("request"),
        kind: "harness.input",
        payload: { kind: "harness.input" },
        presentation: {
          fields: [
            {
              custom: false,
              choices: [{ description: choiceText, label: choiceText, value: "yes" }],
              id: "confirmation",
              label,
              multiSelect: false,
              prompt,
              secret: false,
            },
          ],
          kind: "form",
          title: "Confirm input",
        },
      };
      const session = new ScriptedHarnessSession(
        [base, form].map((request) => ({ data: { request }, type: "request.opened" })),
        "await-requests",
      );
      const resolveRequest = vi.spyOn(session, "resolveRequest");
      const responses: { requestId: RequestId; response: RequestResponse }[] = [
        { requestId: base.id, response: { kind: "choice", optionId: "allow" } },
        { requestId: form.id, response: { answers: { confirmation: ["yes"] }, kind: "form" } },
      ];
      const events = await eventsOfScriptedRun(session, { resolveRequests: responses });
      expectDurableRun(events);
      const requests = events.filter((event) => event.type === "request.opened");
      expect(requests).toHaveLength(2);
      const choice = requests[0]!.data.request;
      expect(choice.id).toBe(base.id);
      expect(choice.presentation.title.length).toBeLessThanOrEqual(requestTitleMaxLength);
      expect(choice.presentation.title).toBe(`${title.slice(0, requestTitleMaxLength - 1)}…`);
      expect(choice.presentation.detail!.length).toBeLessThanOrEqual(requestTextMaxLength);
      expectCut(choice.presentation.detail, detail);
      if (choice.presentation.kind !== "choice") throw new Error("Expected the fitted choice");
      const explain = choice.presentation.options[1]!;
      expect(explain.id).toBe("explain");
      expect(explain.label).toBe(`${label.slice(0, requestLabelMaxLength - 1)}…`);
      expectCut(explain.description, choiceText);
      expect(explain.description!.length).toBeLessThanOrEqual(requestChoiceTextMaxLength);
      const input = requests[1]!.data.request;
      expect(input.id).toBe(form.id);
      expect(input.presentation.kind).toBe("form");
      if (input.presentation.kind !== "form") throw new Error("Expected the fitted form");
      expect(input.presentation.fields).toHaveLength(1);
      expect(input.presentation.fields[0]!.prompt.length).toBeLessThanOrEqual(requestTextMaxLength);
      expectCut(input.presentation.fields[0]!.prompt, prompt);
      const field = input.presentation.fields[0]!;
      expect(field.label).toBe(`${label.slice(0, requestLabelMaxLength - 1)}…`);
      const offered = field.choices![0]!;
      expect(offered.value).toBe("yes");
      expect(offered.label).toBe(`${choiceText.slice(0, requestChoiceTextMaxLength - 1)}…`);
      expectCut(offered.description, choiceText);
      expect(resolveRequest.mock.calls).toEqual(
        responses.map(({ requestId, response }) => [requestId, response]),
      );

      const message = `FAILURE-HEAD:${"f".repeat(100_000)}:FAILURE-TAIL`;
      for (const source of ["engine", "Runner"] as const) {
        const failedSession = new ScriptedHarnessSession(
          source === "engine"
            ? [
                {
                  data: { code: "engine_error", message, retryable: false, status: "failed" },
                  type: "run.failed",
                },
              ]
            : [],
        );
        if (source === "Runner")
          vi.spyOn(failedSession, "execute").mockRejectedValue(new Error(message));
        const failedEvents = await eventsOfScriptedRun(failedSession);
        expectDurableRun(failedEvents, "run.failed");
        expect(
          failedEvents.some((event) => event.type === "run.completed"),
          source,
        ).toBe(false);
        const failure = failedEvents.find((event) => event.type === "run.failed")!;
        expect(failure.data.code, `${source}: ${JSON.stringify(failure.data)}`).toBe(
          source === "engine" ? "engine_error" : "runner_execution_error",
        );
        expect(failure.data.message.length, source).toBeLessThanOrEqual(runFailureMessageMaxLength);
        expectCut(failure.data.message, message);
      }
    });
  });

  it("keeps an interrupted answer that is long in units within a message's limits", async () => {
    const session = new ScriptedHarnessSession(
      Array.from({ length: 300 }, () => ({
        data: { text: "d".repeat(1_000) },
        type: "assistant.delta" as const,
      })),
      "await-interrupt",
    );
    const events = await eventsOfScriptedRun(session, { interrupt: true });
    const message = events.find((event) => event.type === "assistant.message");
    expect(message).toBeDefined();
    expect(() => MessageContentSchema.parse(message!.data.content)).not.toThrow();
    expect(events.at(-1)?.type).toBe("run.interrupted");
  });

  it("runs a Run from an older Host that still states a requester time zone", async () => {
    const session = new RecordingHarnessSession();
    const driver = new FakeHarnessDriver("recording-driver", () => session);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const base = executeCommand(environmentId, "recording-driver");
    const execute = {
      ...base,
      context: { ...base.context, requesterTimeZone: "America/New_York" },
    };
    const sink: RunnerMessageSink = { send: async () => undefined };
    try {
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => session.turns.length === 1 && runtime.activeRunIds().length === 0);
      expect(session.turns[0]?.context).toEqual({
        assignment: null,
        threadState: { previousAssignment: null, previousRun: null },
        startedAt: expect.any(String),
      });
    } finally {
      await runtime.close();
    }
  });

  it("interrupts the active harness turn without detaching the workspace", async () => {
    const driver = new FakeHarnessDriver("blocking-driver", () => new BlockingHarnessSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const commands = Array.from({ length: 3 }, () =>
      executeCommand(environmentId, "blocking-driver"),
    );
    const listProcesses = vi.fn(async () => []);
    const detach = vi.fn(async () => undefined);
    const options = {
      environmentId,
      registry,
      // This harness lives entirely in memory. Real process-tree discovery
      // belongs to execution-containment.test.ts, not this interruption case.
      containment: new ExecutionContainment({
        bootId: "boot-control-test",
        dataDirectory: testPrivateStateRoot,
        listProcesses,
      }),
    };
    const runtime = configuredRuntime(options);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    try {
      for (const execute of commands) {
        await reconcile(registry, execute);
        await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({
          status: "accepted",
        });
        await waitUntil(() =>
          messages.some(
            (message) =>
              message.type === "runner.event" &&
              message.event.runId === execute.context.runId &&
              message.event.type === "run.started",
          ),
        );
        const interruptId = createId("command");
        await expect(
          runtime.handleCommand(
            RunnerCommandSchema.parse({
              commandId: interruptId,
              correlationId: CorrelationIdSchema.parse(interruptId),
              environmentId,
              runId: execute.context.runId,
              threadId: execute.context.threadId,
              type: "run.interrupt",
            }),
            sink,
          ),
        ).resolves.toEqual({ status: "accepted" });
        await waitUntil(() => runtime.activeRunIds().length === 0);
      }
      expect(eventCount(messages, "run.interrupted")).toBe(3);
      expect(listProcesses).toHaveBeenCalled();
      expect(detach).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it("injects a steer into the active turn and reports it as one ordered event", async () => {
    const session = new SteerableHarnessSession();
    const driver = new FakeHarnessDriver("steerable-driver", () => session);
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      registry,
    });
    const execute = executeCommand(environmentId, "steerable-driver");
    await reconcile(registry, execute);
    const messages: RunnerOperationalReport[] = [];
    let failInjectedReceipt = false;
    const receiptFailed = deferred<void>();
    const sink: RunnerMessageSink = {
      send: async (message) => {
        if (
          failInjectedReceipt &&
          message.type === "runner.event" &&
          message.event.type === "message.injected"
        ) {
          receiptFailed.resolve();
          throw new Error("Receipt transport failed");
        }
        messages.push(message);
      },
    };
    const messageId = createId("message");
    try {
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(messages, "run.started"));

      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId,
            runId: execute.context.runId,
            threadId: execute.context.threadId,
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => hasEvent(messages, "message.injected"));

      expect(session.steered).toEqual([
        {
          author: {
            displayName: "User",
            kind: "human",
            principalId: "principal:test",
          },
          content: [{ text: "Steered message", type: "text" }],
          createdAt: expect.any(String),
          kind: "input",
          messageId,
        },
      ]);
      const injected = messages.flatMap((message) =>
        message.type === "runner.event" && message.event.type === "message.injected"
          ? [message.event]
          : [],
      );
      expect(injected).toHaveLength(1);
      expect(injected[0]).toMatchObject({
        data: { messageId },
        ordinal: 1,
        runId: execute.context.runId,
      });

      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId: createId("message"),
            runId: execute.context.runId,
            threadId: createId("thread"),
          }),
          sink,
        ),
      ).resolves.toMatchObject({ error: { code: "forbidden" }, status: "rejected" });

      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId: createId("message"),
            runId: createId("run"),
            threadId: execute.context.threadId,
          }),
          sink,
        ),
      ).resolves.toMatchObject({ error: { code: "not_found" }, status: "rejected" });

      session.rejectNextSteer = true;
      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId: createId("message"),
            runId: execute.context.runId,
            threadId: execute.context.threadId,
          }),
          sink,
        ),
      ).resolves.toMatchObject({
        error: { code: "conflict", message: "No steerable turn is active", retryable: false },
        status: "rejected",
      });
      expect(eventCount(messages, "message.injected")).toBe(1);

      failInjectedReceipt = true;
      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId: createId("message"),
            runId: execute.context.runId,
            threadId: execute.context.threadId,
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
      await receiptFailed.promise;
      failInjectedReceipt = false;
      expect(session.steered).toHaveLength(2);
      // The receipt is still in the journal and will replay on the next connection.
      expect(eventCount(messages, "message.injected")).toBe(1);

      session.unknownNextSteer = true;
      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId: createId("message"),
            runId: execute.context.runId,
            threadId: execute.context.threadId,
          }),
          sink,
        ),
      ).resolves.toMatchObject({
        message: "Steer delivery could not be confirmed",
        status: "uncertain",
      });
      expect(eventCount(messages, "message.injected")).toBe(1);
      await runtime.connectionLost(sink);
      runtime.attachInventory();
      await runtime.attach(
        {
          ...testConnectionFence,
          leaseMs: execute.context.executionLeaseMs,
          results: [{ nextOrdinal: 2, runId: execute.context.runId, status: "attached" }],
          type: "host.executions.attached",
        },
        { send: async (message) => void messages.push(message) },
      );
      await waitUntil(() => eventCount(messages, "message.injected") === 2);
      const ordinals = messages.flatMap((message) =>
        message.type === "runner.event" ? [message.event.ordinal] : [],
      );
      expect(ordinals).toEqual([...ordinals].sort((left, right) => left - right));
    } finally {
      await runtime.close();
    }
  });

  it("rejects a steer for a harness that does not advertise steering", async () => {
    const driver = new FakeHarnessDriver("blocking-driver", () => new BlockingHarnessSession());
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      registry,
    });
    const execute = executeCommand(environmentId, "blocking-driver");
    await reconcile(registry, execute);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        messages.push(message);
      },
    };
    try {
      await runtime.handleCommand(execute, sink);
      await waitUntil(() => hasEvent(messages, "run.started"));
      await expect(
        runtime.handleCommand(
          steerCommand(environmentId, {
            messageId: createId("message"),
            runId: execute.context.runId,
            threadId: execute.context.threadId,
          }),
          sink,
        ),
      ).resolves.toMatchObject({
        error: { code: "conflict", message: "Harness does not support steering" },
        status: "rejected",
      });
      expect(hasEvent(messages, "message.injected")).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it(
    "runs a production Personal turn over its co-located loopback Host transports",
    { timeout: 30_000 },
    async () => {
      const driver = new FakeHarnessDriver();
      const registry = new HarnessRegistry();
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const runtime = configuredRuntime({
        deploymentShape: testPersonalDeploymentShape,
        environmentId,
        mode: "production",
        hostTransport: createHostTransport({
          mode: "production",
          hostOrigin: new URL("http://127.0.0.1:4310"),
        }),
        registry,
      });
      const base = executeCommand(environmentId, "test-driver");
      const command = RunnerCommandSchema.parse({
        ...base,
        context: {
          ...base.context,
        },
      }) as Extract<RunnerCommand, { type: "run.execute" }>;
      const messages: RunnerOperationalReport[] = [];
      await reconcile(registry, command);
      try {
        await expect(
          runtime.handleCommand(command, { send: async (message) => void messages.push(message) }),
        ).resolves.toEqual({ status: "accepted" });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        expect(messages).toContainEqual(
          expect.objectContaining({ event: expect.objectContaining({ type: "run.completed" }) }),
        );
        expect(messages).not.toContainEqual(
          expect.objectContaining({ event: expect.objectContaining({ type: "run.failed" }) }),
        );
      } finally {
        await runtime.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "provisions SSH machine access for any engine without a per-engine matrix, and gates only full-access-only drivers",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "opensteer-runtime-machine-access-"));
      try {
        const workspacePath = join(root, "workspace");
        await mkdir(workspacePath, { recursive: true });
        const privateStateDirectory = join(root, "private");
        await mkdir(privateStateDirectory, { recursive: true });
        const registry = new HarnessRegistry();
        const antigravity = new FakeHarnessDriver("antigravity");
        const restricted = new FakeHarnessDriver("restricted-sandbox", undefined, [], true);
        registry.registerDriver(antigravity);
        registry.registerDriver(restricted);

        const environmentId = createId("environment");
        const runtime = configuredRuntime({
          environmentId,
          machineAccess: {
            helperBinary: testNativeFsHelperBinary,
          },
          privateStateDirectory,
          registry,
          workspacePrepare: async () => ({ instructions: undefined, path: workspacePath }),
        });

        const machineAccess = {
          callerMachineName: "Tim's MacBook Pro",
          machines: [
            {
              alias: "office-mac",
              commands: true,
              forwarding: true,
              fullDiskAccess: true,
              hostPublicKey:
                "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
              lastSeenAt: new Date().toISOString(),
              name: "Tim's MacBook Pro (2)",
              platform: "darwin" as const,
              runnerId: createId("runner"),
              shares: [],
              status: "online" as const,
            },
          ],
          omittedMachines: 0,
        };

        try {
          const messages: RunnerOperationalReport[] = [];
          const sink: RunnerMessageSink = {
            send: async (message) => void messages.push(message),
          };
          const runOnce = async (
            driverKind: string,
            accessMode: "auto" | "full-access",
          ): Promise<void> => {
            const before = messages.length;
            const base = executeCommand(environmentId, driverKind);
            const command = RunnerCommandSchema.parse({
              ...base,
              context: { ...base.context, accessMode, machineAccess },
            }) as Extract<RunnerCommand, { type: "run.execute" }>;
            await reconcile(registry, command);
            await expect(runtime.handleCommand(command, sink)).resolves.toEqual({
              status: "accepted",
            });
            await waitUntil(() => runtime.activeRunIds().length === 0);
            expect(hasEvent(messages.slice(before), "run.completed")).toBe(true);
          };

          // Any engine without machineAccessRequiresFullAccess works in auto mode.
          await runOnce("antigravity", "auto");
          expect(antigravity.context?.commandEnvironment?.PATH).toBeTruthy();
          expect(antigravity.context?.machineAccessNotice).toContain(
            "- office-mac (macOS, online):",
          );

          // A driver whose sandbox blocks AF_UNIX outside full-access skips setup in auto mode,
          // and receives full SSH routes once switched to full-access.
          await runOnce("restricted-sandbox", "auto");
          expect(restricted.contexts[0]?.commandEnvironment?.PATH).toBeUndefined();
          expect(restricted.contexts[0]?.machineAccessNotice).toContain(
            "This AI engine reaches other computers only in Full access mode",
          );

          await runOnce("restricted-sandbox", "full-access");
          expect(restricted.contexts[1]?.commandEnvironment?.PATH).toBeTruthy();
          expect(restricted.contexts[1]?.machineAccessNotice).toContain(
            "- office-mac (macOS, online):",
          );
        } finally {
          await runtime.close();
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );
});

describe("harness process environment", () => {
  it("passes the lowercase HTTPS proxy through to engines on macOS and Linux", () => {
    const source = { https_proxy: "http://proxy.invalid:8080" };
    expect(harnessProcessEnvironment(source, [], "darwin")).toEqual(source);
    expect(harnessProcessEnvironment(source, [], "linux")).toEqual(source);
  });

  it("keeps the Windows baseline and engine variables but no Runner credentials", () => {
    const source = {
      CLAUDE_CONFIG_DIR: "C:\\Users\\Ada\\.claude",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      NODE_OPTIONS: "--require evil.js",
      OPENSTEER_RUNNER_TOKEN: "private",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      Path: "C:\\Windows\\system32",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\Ada",
    };
    expect(harnessProcessEnvironment(source, ["CLAUDE_CONFIG_DIR"], "win32")).toEqual({
      CLAUDE_CONFIG_DIR: "C:\\Users\\Ada\\.claude",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      PATH: "C:\\Windows\\system32",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\Ada",
    });
    expect(harnessProcessEnvironment(source, [], "darwin")).toEqual({
      USERPROFILE: "C:\\Users\\Ada",
    });
  });

  it("hands the engine the person's proxy and certificates, for every task", () => {
    const network = {
      ALL_PROXY: "socks5://proxy.example.test:1080",
      HTTPS_PROXY: "http://person:fake-proxy-password@proxy.example.test:8080",
      HTTP_PROXY: "http://proxy.example.test:8080",
      NODE_EXTRA_CA_CERTS: "/etc/company/ca.pem",
      NO_PROXY: "localhost,127.0.0.1",
      SSL_CERT_DIR: "/etc/company/certs",
      SSL_CERT_FILE: "/etc/company/ca.pem",
    };
    expect(
      harnessProcessEnvironment({ ...network, OPENSTEER_RUNNER_TOKEN: "private" }, [], "darwin"),
    ).toEqual(network);
  });

  it("starts a fresh session and never resumes the old reference when personalContext narrows", async () => {
    let calls = 0;
    const driver = new FakeHarnessDriver("claude", () => {
      calls += 1;
      const session = new FakeHarnessSession();
      Object.defineProperty(session, "providerSessionReference", {
        value: `claude-native-session-${calls}`,
      });
      return session;
    });
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    try {
      const ownCommand = executeCommand(environmentId, "claude");
      await reconcile(registry, ownCommand);
      await runtime.handleCommand(ownCommand, sink);
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.event" &&
            message.event.runId === ownCommand.context.runId &&
            message.event.type === "run.completed",
        ),
      );
      const rotatedCommand = RunnerCommandSchema.parse({
        ...ownCommand,
        commandId: createId("command"),
        correlationId: CorrelationIdSchema.parse(createId("command")),
        context: {
          ...ownCommand.context,
          personalContext: false,
          personLineage: false,
          providerSessionId: createId("providerSession"),
          providerSessionReference: null,
          runId: createId("run"),
        },
      }) as Extract<RunnerCommand, { readonly type: "run.execute" }>;
      await runtime.handleCommand(rotatedCommand, sink);
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.event" &&
            message.event.runId === rotatedCommand.context.runId &&
            message.event.type === "run.completed",
        ),
      );
      expect(driver.contexts.map((context) => context.personalContext)).toEqual([true, false]);
      expect(driver.resumedReferences).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("keeps a proxy password out of a Run's recorded failure", async () => {
    const session = new ScriptedHarnessSession([
      {
        data: {
          code: "engine_error",
          message: "stream failed via http://person:fake-proxy-password@proxy.example.test:8080",
          retryable: false,
          status: "failed",
        },
        type: "run.failed",
      },
    ]);
    const failure = (await eventsOfScriptedRun(session)).find(
      (event) => event.type === "run.failed",
    )!;
    expect(JSON.stringify(failure)).not.toContain("fake-proxy-password");
    expect(failure.data.message).toBe(
      "stream failed via http://[REDACTED]@proxy.example.test:8080",
    );
  });

  it("keeps configured proxy credentials out of an engine inspection failure", async () => {
    const proxy = "http://alice:p@ss/word@proxy.invalid:8080";
    vi.stubEnv("HTTPS_PROXY", proxy);
    const driverKind = HarnessIdSchema.parse("inspection-proxy-test");
    const registry = new HarnessRegistry();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      inspect: async () => {
        throw new Error(`Inspection failed via ${proxy}`);
      },
    });
    const runtime = configuredRuntime({
      environmentId: createId("environment"),
      networkSecrets: networkCredentialSecrets({ HTTPS_PROXY: process.env.HTTPS_PROXY }),
      registry,
    });
    try {
      await expect(
        runtime.inspectHarnesses(
          [harnessDefinition(driverKind, "Proxy inspection", 1)],
          new AbortController().signal,
          true,
        ),
      ).resolves.toMatchObject([
        {
          detail: "Inspection failed via http://[REDACTED]@proxy.invalid:8080",
          status: "error",
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
      await runtime.close();
    }
  });

  it("keeps configured proxy credentials out of a rejected command", async () => {
    const proxy = "http://alice:p@ss/word@proxy.invalid:8080";
    vi.stubEnv("HTTPS_PROXY", proxy);
    const environmentId = createId("environment");
    const driverKind = HarnessIdSchema.parse("rejection-proxy-test");
    const registry = new HarnessRegistry();
    vi.spyOn(registry, "driverInstallation").mockResolvedValue({
      descriptor: {
        detail: `Update unavailable via ${proxy}`,
        latestVersion: null,
        scope: "ambient",
        update: "manual",
        version: "1.0.0",
      },
    });
    const runtime = configuredRuntime({
      environmentId,
      networkSecrets: networkCredentialSecrets({ HTTPS_PROXY: process.env.HTTPS_PROXY }),
      registry,
    });
    try {
      await expect(
        runtime.handleCommand(updateCommand(environmentId, driverKind), {
          send: async () => undefined,
        }),
      ).resolves.toMatchObject({
        error: { message: "Update unavailable via http://[REDACTED]@proxy.invalid:8080" },
        status: "rejected",
      });
    } finally {
      vi.unstubAllEnvs();
      await runtime.close();
    }
  });

  it.each([
    [true, true, false],
    [false, true, false],
    [false, false, false],
    [false, false, true],
    [false, true, true],
  ])(
    "attributes a memory kill to the right engine group (shared %s, engine died %s, usage limit %s)",
    async (shared, died, limit) => {
      const dir = await mkdtemp(join(tmpdir(), "runner-kill-"));
      const eventsFile = join(dir, "memory.events");
      await writeFile(eventsFile, "oom_kill 0\n");
      const containment = new ExecutionContainment({
        bootId: "boot-test",
        dataDirectory: dirname(testPrivateStateRoot),
        listProcesses: async () => [],
      });
      const directory = vi.spyOn(containment, "groupDirectory").mockReturnValue(dir);
      const pool = new WorkerPlacement(new PccClient("test"));
      vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
      vi.spyOn(pool, "sweep").mockResolvedValue();
      vi.spyOn(pool, "enabled").mockReturnValue(true);
      const gate = deferred<void>();
      const registry = new HarnessRegistry();
      const driver = new FakeHarnessDriver(
        "test-driver",
        () => new GatedFailureSession(gate.promise, limit ? "harness_usage_limit" : undefined),
      );
      const create = driver.create.bind(driver);
      driver.create = async (input) => {
        const adapter = await create(input);
        return {
          ...adapter,
          capabilities: { ...adapter.capabilities, sharedEngineProcess: shared },
        };
      };
      registry.registerDriver(driver);
      const environmentId = createId("environment");
      const command = executeCommand(environmentId);
      const scope = "engine-" + command.context.harnessInstanceId;
      const engineKilled = vi.fn(
        (name: string) => died && (!shared || name === containment.scope(scope)),
      );
      const runtime = configuredRuntime({
        containment,
        registry,
        environmentId,
        engineKilled,
        memoryKills: { mark: () => 0, claimKill: () => true },
      });
      const events: RunnerOperationalReport[] = [];
      try {
        await reconcile(registry, command);
        await runtime.handleCommand(command, {
          send: async (message) => {
            events.push(message);
          },
        });
        await waitUntil(() => hasEvent(events, "run.started"));
        await writeFile(eventsFile, "oom_kill 1\n");
        gate.resolve();
        await waitUntil(() => hasEvent(events, "run.failed"));
        expect(events).toContainEqual(
          expect.objectContaining({
            event: expect.objectContaining({
              data: expect.objectContaining(
                died && !limit
                  ? { code: "run_out_of_memory" }
                  : {
                      code: limit ? "harness_usage_limit" : "opencode_harness_error",
                      message: expect.stringContaining("also killed"),
                    },
              ),
            }),
          }),
        );
        if (shared) {
          expect(directory).toHaveBeenCalledWith(scope);
          expect(engineKilled).toHaveBeenCalledWith(containment.scope(scope));
        } else {
          expect(engineKilled).toHaveBeenCalledTimes(limit ? 0 : 1);
        }
      } finally {
        gate.resolve();
        await runtime.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("tells the Run whose engine the kernel killed for memory, not another Run failing beside it, and claims nothing for a Run that completed", async () => {
    const environmentId = createId("environment");
    const registry = new HarnessRegistry();
    const killedKind = HarnessIdSchema.parse("memory-killed-engine-test");
    const otherKind = HarnessIdSchema.parse("memory-other-failure-test");
    const completedKind = HarnessIdSchema.parse("memory-completed-test");
    const engineDies = deferred<void>();
    // Its engine is killed while the other Run runs beside it; its driver sees only its stream end.
    registry.registerDriver(
      new FakeHarnessDriver(killedKind, () => new GatedFailureSession(engineDies.promise)),
    );
    registry.registerDriver(
      new FakeHarnessDriver(
        otherKind,
        () =>
          new ScriptedHarnessSession([
            {
              data: {
                code: "engine_error",
                message: "Its own failure",
                retryable: false,
                status: "failed",
              },
              type: "run.failed",
            },
          ]),
      ),
    );
    registry.registerDriver(
      new FakeHarnessDriver(
        completedKind,
        () =>
          new ScriptedHarnessSession([{ data: { status: "completed" }, type: "run.completed" }]),
      ),
    );
    const killed = executeCommand(environmentId, killedKind);
    const other = executeCommand(environmentId, otherKind);
    const completed = executeCommand(environmentId, completedKind);
    // One kill counted for the whole Runner after the killed Run started, and a SIGKILL nobody
    // stopping it sent of the killed Run's engine only. Each Run keeps the count as it starts.
    let count = 0;
    const marks = vi.fn(() => ++count);
    let kills = 1;
    const claims = vi.fn((since: number | undefined) =>
      since === 1 && kills > 0 ? (kills--, true) : false,
    );
    const pool = new WorkerPlacement(new PccClient("test"));
    vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
    vi.spyOn(pool, "sweep").mockResolvedValue();
    vi.spyOn(pool, "enabled").mockReturnValue(true);
    const finished = vi.spyOn(pool.memory, "finished");
    const info = vi.fn();
    const runtime = configuredRuntime({
      logger: { info, error: vi.fn() },
      engineKilled: (scope) =>
        scope.endsWith(`.${killed.context.runId}-${killed.context.bindingGeneration}`),
      environmentId,
      memoryKills: { claimKill: claims, mark: marks },
      registry,
    });
    try {
      const events: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          events.push(message);
        },
      };
      const end = (command: ReturnType<typeof executeCommand>) =>
        events.find(
          (message) =>
            message.type === "runner.event" &&
            message.event.runId === command.context.runId &&
            (message.event.type === "run.failed" || message.event.type === "run.completed"),
        );
      await reconcile(registry, killed, other, completed);
      await expect(runtime.handleCommand(killed, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => hasEvent(events, "run.started"));
      // The other Run fails for its own reason while the kill is counted: it keeps its words.
      await expect(runtime.handleCommand(other, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => end(other) !== undefined);
      expect(end(other)).toMatchObject({
        event: { data: { code: "engine_error" }, type: "run.failed" },
      });
      expect(claims).not.toHaveBeenCalled();
      // The killed Run's end claims the kill: it ran out of memory, in its own words.
      engineDies.resolve();
      await waitUntil(() => end(killed) !== undefined);
      expect(end(killed)).toMatchObject({
        event: {
          data: {
            code: "run_out_of_memory",
            ownerMessage:
              "This Run ran out of memory and was stopped. What it did before then stays as it is.",
            status: "failed",
          },
          type: "run.failed",
        },
      });
      expect(claims).toHaveBeenCalledTimes(1);
      // It claimed only a kill counted since it started.
      expect(claims).toHaveBeenCalledWith(1);
      // A Run that completed reads the count only as it starts, and claims nothing (rule 7).
      await expect(runtime.handleCommand(completed, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => end(completed) !== undefined);
      expect(claims).toHaveBeenCalledTimes(1);
      expect(marks).toHaveBeenCalledTimes(3);
      expect(info).toHaveBeenCalledWith(
        "run.measurements",
        expect.objectContaining({
          runId: killed.context.runId,
          oom: true,
          dispatch: expect.any(Number),
          firstEvent: expect.any(Number),
        }),
      );
      expect(finished.mock.calls.filter((call) => call[3])).toEqual([
        [killed.context.runId, killedKind, undefined, true, false, undefined],
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("keeps a proxy password out of retry messages, failure messages, and start-up errors in events, catalogs, and logs (G7)", async () => {
    const proxy = "http://alice:p@ss/word?q#g7@proxy.invalid:8080";
    const tokenProxy = "http://proxy-token-g7@proxy.invalid:8080";
    const password = "p@ss/word?q#g7";
    const token = "proxy-token-g7";
    const secrets = networkCredentialSecrets({ HTTP_PROXY: tokenProxy, HTTPS_PROXY: proxy });
    const logs: Array<{
      readonly level: "error" | "info";
      readonly message: string;
      readonly details: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    const logger = {
      error: (message: string, details?: Readonly<Record<string, unknown>>) => {
        logs.push({ details, level: "error", message });
      },
      info: (message: string, details?: Readonly<Record<string, unknown>>) => {
        logs.push({ details, level: "info", message });
      },
    };
    const environmentId = createId("environment");
    const driverKind = HarnessIdSchema.parse("g7-proxy-redaction-test");
    const registry = new HarnessRegistry();
    let mode: "retry-and-fail" | "startup-throw" = "retry-and-fail";
    const driver = new FakeHarnessDriver(driverKind, () => {
      if (mode === "startup-throw") {
        throw new Error(`Engine start-up failed via ${proxy}`);
      }
      return new ScriptedHarnessSession([
        {
          data: {
            attempt: 1,
            code: "proxy_error",
            maxAttempts: 5,
            message: `Retrying request via ${proxy}`,
            status: "retrying",
          },
          type: "run.retry",
        },
        {
          data: {
            code: "engine_error",
            message: `Run failed via ${proxy}`,
            ownerMessage: `Owner detail via ${proxy}`,
            retryable: false,
            status: "failed",
          },
          type: "run.failed",
        },
      ]);
    });
    registry.registerDriver(
      Object.assign(driver, {
        inspect: async () => ({
          connections: [],
          detail: `Engine start-up check unavailable via ${proxy} and ${tokenProxy}`,
          status: "unavailable" as const,
        }),
      }),
    );
    const runtime = configuredRuntime({
      environmentId,
      logger,
      networkSecrets: secrets,
      registry,
    });
    runtime.setHostRunRetryEvents(true);
    try {
      const inspected = await runtime.inspectHarnesses(
        [harnessDefinition(driverKind, "G7 proxy redaction", 1)],
        new AbortController().signal,
        true,
      );
      expect(inspected).toMatchObject([
        {
          detail:
            "Engine start-up check unavailable via http://[REDACTED]@proxy.invalid:8080 and http://[REDACTED]@proxy.invalid:8080",
          status: "unavailable",
        },
      ]);

      const retryAndFailCommand = executeCommand(environmentId, driverKind);
      const startupCommand = executeCommand(environmentId, driverKind);
      await reconcile(registry, retryAndFailCommand, startupCommand);
      const events: RunnerOperationalReport[] = [];
      const sink: RunnerMessageSink = {
        send: async (message) => {
          events.push(message);
        },
      };
      await expect(runtime.handleCommand(retryAndFailCommand, sink)).resolves.toEqual({
        status: "accepted",
      });
      await waitUntil(() =>
        events.some(
          (message) =>
            message.type === "runner.event" &&
            message.event.runId === retryAndFailCommand.context.runId &&
            message.event.type === "run.failed",
        ),
      );
      const retryEvent = events.find(
        (message) =>
          message.type === "runner.event" &&
          message.event.runId === retryAndFailCommand.context.runId &&
          message.event.type === "run.retry",
      );
      const failedEvent = events.find(
        (message) =>
          message.type === "runner.event" &&
          message.event.runId === retryAndFailCommand.context.runId &&
          message.event.type === "run.failed",
      );
      expect(retryEvent).toMatchObject({
        event: {
          data: { message: "Retrying request via http://[REDACTED]@proxy.invalid:8080" },
          type: "run.retry",
        },
      });
      expect(failedEvent).toMatchObject({
        event: {
          data: {
            message: "Run failed via http://[REDACTED]@proxy.invalid:8080",
            ownerMessage: "Owner detail via http://[REDACTED]@proxy.invalid:8080",
          },
          type: "run.failed",
        },
      });

      mode = "startup-throw";
      await expect(runtime.handleCommand(startupCommand, sink)).resolves.toEqual({
        status: "accepted",
      });
      await waitUntil(() =>
        events.some(
          (message) =>
            message.type === "runner.event" &&
            message.event.runId === startupCommand.context.runId &&
            message.event.type === "run.failed",
        ),
      );
      const startupFailedEvent = events.find(
        (message) =>
          message.type === "runner.event" &&
          message.event.runId === startupCommand.context.runId &&
          message.event.type === "run.failed",
      );
      expect(startupFailedEvent).toMatchObject({
        event: {
          data: {
            message:
              "Starting AI engine: Engine start-up failed via http://[REDACTED]@proxy.invalid:8080",
          },
          type: "run.failed",
        },
      });

      for (const secret of [password, token]) {
        expect(JSON.stringify(inspected)).not.toContain(secret);
        expect(JSON.stringify(events)).not.toContain(secret);
        expect(JSON.stringify(logs)).not.toContain(secret);
      }
      expect(logs.some((entry) => entry.message === "run.failed")).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});

describe("Runner runtime test waits", () => {
  let outsideTest: Promise<unknown> | undefined;
  beforeAll(() => {
    outsideTest = waitUntil(() => true).then(
      () => "waited",
      (error: unknown) => error,
    );
  });

  it("refuses to wait outside a test, where no test budget bounds it", async () => {
    expect(String(await outsideTest)).toContain("outside a test");
  });

  it("keeps waiting past two seconds of the test's clock while its budget remains", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let checks = 0;
      await waitUntil(() => {
        checks += 1;
        vi.setSystemTime(Date.now() + 2_001);
        return checks === 3;
      });
      expect(checks).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  let abandoned: { readonly polls: () => number; readonly ended: Promise<unknown> } | undefined;

  it.fails("fails at its test's deadline and then polls no more", { timeout: 100 }, async () => {
    let polls = 0;
    const waiting = waitUntil(() => {
      polls += 1;
      return false;
    });
    abandoned = {
      polls: () => polls,
      ended: waiting.then(
        () => "condition met",
        (error: unknown) => error,
      ),
    };
    await waiting;
  });

  // The deadline ends that test before it can watch its own wait end, so the
  // suite checks the wait once the test is over, whenever the test ran.
  afterAll(async () => {
    if (!abandoned) return;
    expect(String(await abandoned.ended)).toContain("Test timed out in 100ms");
    // Settling alone would not show the loop stopped; ten poll intervals must add no check.
    const polls = abandoned.polls();
    await delay(50);
    expect(abandoned.polls()).toBe(polls);
  });
});

const fakeHarnessCapabilities: HarnessCapabilities = {
  approvals: true,
  attachments: false,
  interruption: true,
  mcpImageContent: false,
  resume: true,
  steering: false,
  toolCalls: true,
  userInput: true,
};

const fakeHarnessAccessModes = ThreadAccessModeSchema.options;

/** One first-party source, the shape every runnable driver must declare. */
const fakeHarnessSources = [
  {
    fields: [],
    kind: "first-party",
    label: "Test source",
    quota: "none",
    sourceId: "test",
    stateKinds: ["ambient", "isolated"],
  },
] as const satisfies readonly HarnessSourceDescriptor[];

class FakeHarnessDriver implements HarnessDriver {
  readonly kind;
  capabilities: HarnessCapabilities = fakeHarnessCapabilities;
  readonly accessModes = fakeHarnessAccessModes;
  readonly sources = fakeHarnessSources;
  readonly configSchema = z.strictObject({});
  readonly environmentVariables: readonly string[];
  readonly machineAccessRequiresFullAccess: boolean;
  /** Mirrors Codex: one native session store for every profile of this driver. */
  readonly providerStoreScope: HarnessProviderStoreScope = {
    kind: "driver-shared",
    ambientHome: { environmentVariable: "TEST_DRIVER_HOME", relativeHomePath: ".test-driver" },
  };
  readonly #sessionFactory: (context: HarnessSessionContext) => HarnessSession;
  context: HarnessSessionContext | undefined;
  readonly contexts: HarnessSessionContext[] = [];
  readonly resumedReferences: string[] = [];

  constructor(
    kind = "test-driver",
    sessionFactory: (context: HarnessSessionContext) => HarnessSession = () =>
      new FakeHarnessSession(),
    environmentVariables: readonly string[] = [],
    machineAccessRequiresFullAccess = false,
  ) {
    this.kind = HarnessIdSchema.parse(kind);
    this.#sessionFactory = sessionFactory;
    this.environmentVariables = environmentVariables;
    this.machineAccessRequiresFullAccess = machineAccessRequiresFullAccess;
  }

  async create(input: { readonly instanceId: HarnessInstanceId }): Promise<HarnessAdapter> {
    return {
      capabilities: this.capabilities,
      close: async () => undefined,
      instanceId: input.instanceId,
      resumeSession: async (reference, context) => {
        this.context = context;
        this.contexts.push(context);
        this.resumedReferences.push(reference);
        return this.#sessionFactory(context);
      },
      startSession: async (context) => {
        this.context = context;
        this.contexts.push(context);
        return this.#sessionFactory(context);
      },
    };
  }
}

class InteractiveHarnessSession implements HarnessSession {
  readonly providerSessionReference = "interactive-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #approval = deferred<boolean>();
  readonly #context: HarnessSessionContext;
  readonly #input = deferred<Readonly<Record<string, readonly string[]>>>();

  constructor(context: HarnessSessionContext) {
    this.#context = context;
  }

  async execute(turn: HarnessRunInput): Promise<void> {
    turn.signal.addEventListener("abort", () => this.#approval.resolve(false), { once: true });
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    publish(this.#stream, {
      data: {
        request: {
          callId: "approval-test",
          cancellationReason: null,
          createdAt: new Date().toISOString(),
          id: testApprovalRequestId,
          kind: "harness.approval",
          mode: "live",
          originatingOccurrenceId: null,
          originatingRunId: turn.runId,
          originatingThreadId: this.#context.threadId,

          payload: { kind: "harness.approval" },
          presentation: {
            detail: "Allow the test action?",
            kind: "choice",
            options: [
              { hint: "reject-once", id: "reject", label: "Reject" },
              { hint: "allow-once", id: "allow", label: "Allow" },
            ],
            risk: "low",
            title: "Test approval",
          },
          requestedBy: turn.requestedBy,
          requiredActor: "requester",
          resolvedAt: null,
          resolvedBy: null,
          response: null,
          status: "pending",
        },
      },
      type: "request.opened",
    });
    if (!(await this.#approval.promise)) return;
    publish(this.#stream, {
      data: {
        request: {
          callId: "input-test",
          cancellationReason: null,
          createdAt: new Date().toISOString(),
          id: testInputRequestId,
          kind: "harness.input",
          mode: "live",
          originatingOccurrenceId: null,
          originatingRunId: turn.runId,
          originatingThreadId: this.#context.threadId,

          payload: { kind: "harness.input" },
          presentation: {
            fields: [
              {
                custom: false,
                id: "confirmation",
                multiSelect: false,
                prompt: "Continue?",
                secret: false,
              },
            ],
            kind: "form",
            title: "Input needed",
          },
          requestedBy: turn.requestedBy,
          requiredActor: "requester",
          resolvedAt: null,
          resolvedBy: null,
          response: null,
          status: "pending",
        },
      },
      type: "request.opened",
    });
    await this.#input.promise;
    publish(this.#stream, { data: { status: "completed" }, type: "run.completed" });
  }

  async interrupt(): Promise<void> {}

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    if (requestId === testApprovalRequestId && response.kind === "choice") {
      this.#approval.resolve(response.optionId === "allow");
      return;
    }
    if (requestId === testInputRequestId && response.kind === "form") {
      this.#input.resolve(response.answers);
      return;
    }
    throw new Error("Request not found");
  }

  async stop(): Promise<void> {
    this.#stream.close();
  }
}

/** A session on an engine shared with other Runs, whose stop settles when the test says. */
class SharedEngineSession implements HarnessSession {
  readonly providerSessionReference = "shared-provider-session";
  readonly engineProcess: "own" | "shared";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #interrupted = deferred<void>();
  readonly #settled: Promise<void>;
  #stopping: Promise<void> | undefined;
  stops = false;
  readonly retireEngine?: (reason: string) => Promise<void>;

  constructor(
    settled: Promise<void>,
    engineProcess: "own" | "shared" = "shared",
    retire?: (reason: string) => Promise<void>,
  ) {
    this.#settled = settled;
    this.engineProcess = engineProcess;
    if (retire) this.retireEngine = retire;
  }

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    await this.#interrupted.promise;
    publish(this.#stream, { data: { status: "interrupted" }, type: "run.interrupted" });
  }

  async interrupt(): Promise<void> {
    this.#interrupted.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  stop(): Promise<void> {
    this.stops = true;
    this.#interrupted.resolve();
    this.#stopping ??= this.#settled.then(() => this.#stream.close());
    return this.#stopping;
  }
}

/** Starts, then ends in its driver's failure once `dies` settles, as when its engine is killed. */
class GatedFailureSession implements HarnessSession {
  readonly providerSessionReference = "gated-failure-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #dies: Promise<void>;

  readonly code: string;
  constructor(dies: Promise<void>, code = "opencode_harness_error") {
    this.code = code;
    this.#dies = dies;
  }

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    await this.#dies;
    publish(this.#stream, {
      data: {
        code: this.code,
        message: "OpenCode event stream failed: terminated",
        retryable: false,
        status: "failed",
      },
      type: "run.failed",
    });
  }

  async interrupt(): Promise<void> {}

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#stream.close();
  }
}

class BlockingHarnessSession implements HarnessSession {
  readonly providerSessionReference = "blocking-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #interrupted = deferred<void>();

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    await this.#interrupted.promise;
    publish(this.#stream, { data: { status: "interrupted" }, type: "run.interrupted" });
  }

  async interrupt(): Promise<void> {
    this.#interrupted.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#interrupted.resolve();
    this.#stream.close();
  }
}

/** Streams an answer long in UTF-8 bytes, then waits to be interrupted mid-answer. */
class HangulStreamHarnessSession implements HarnessSession {
  readonly providerSessionReference = "hangul-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({
    maxBytes: 64 * 1_024 * 1_024,
    maxItems: 10_000,
  });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #interrupted = deferred<void>();

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    for (let index = 0; index < 120; index += 1) {
      publish(this.#stream, { data: { text: "한".repeat(1_000) }, type: "assistant.delta" });
    }
    await this.#interrupted.promise;
    publish(this.#stream, { data: { status: "interrupted" }, type: "run.interrupted" });
  }

  async interrupt(): Promise<void> {
    this.#interrupted.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#interrupted.resolve();
    this.#stream.close();
  }
}

/** Streams emoji past a stream's tail length, so the tail is cut between two halves of one. */
class EmojiStreamHarnessSession implements HarnessSession {
  readonly providerSessionReference = "emoji-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({
    maxBytes: 64 * 1_024 * 1_024,
    maxItems: 10_000,
  });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #interrupted = deferred<void>();

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    for (let index = 0; index < 60; index += 1) {
      publish(this.#stream, { data: { text: "😀".repeat(1_000) }, type: "assistant.delta" });
    }
    publish(this.#stream, { data: { text: "a" }, type: "assistant.delta" });
    await this.#interrupted.promise;
    publish(this.#stream, { data: { status: "interrupted" }, type: "run.interrupted" });
  }

  async interrupt(): Promise<void> {
    this.#interrupted.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#interrupted.resolve();
    this.#stream.close();
  }
}

/** Reports one completed reasoning block longer in UTF-8 than a durable event may be. */
/** Reports the durable events it is given as one turn, then completes. */
class ScriptedHarnessSession implements HarnessSession {
  readonly providerSessionReference = "scripted-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({
    maxBytes: 64 * 1_024 * 1_024,
    maxItems: 10_000,
  });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #interrupted = deferred<void>();

  readonly #script: readonly HarnessEvent[];
  readonly #ending: "complete" | "await-interrupt" | "await-requests" | "complete-on-interrupt";
  #requestResolved = deferred<void>();

  constructor(
    script: readonly HarnessEvent[],
    ending:
      "complete" | "await-interrupt" | "await-requests" | "complete-on-interrupt" = "complete",
  ) {
    this.#script = script;
    this.#ending = ending;
  }

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    for (const event of this.#script) {
      this.#requestResolved = deferred<void>();
      publish(this.#stream, event);
      if (this.#ending === "await-requests" && event.type === "request.opened") {
        await this.#requestResolved.promise;
      }
    }
    if (this.#ending === "complete-on-interrupt") await this.#interrupted.promise;
    if (this.#ending === "await-interrupt") {
      await this.#interrupted.promise;
      publish(this.#stream, { data: { status: "interrupted" }, type: "run.interrupted" });
      return;
    }
    publish(this.#stream, { data: { status: "completed" }, type: "run.completed" });
  }

  async interrupt(): Promise<void> {
    this.#interrupted.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {
    this.#requestResolved.resolve();
  }

  async stop(): Promise<void> {
    this.#interrupted.resolve();
    this.#requestResolved.resolve();
    this.#stream.close();
  }
}

class ReasoningHarnessSession implements HarnessSession {
  readonly providerSessionReference = "long-reasoning-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({
    maxBytes: 64 * 1_024 * 1_024,
    maxItems: 100,
  });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;

  readonly #between: (publishEvent: (event: HarnessEvent) => void) => Promise<void>;

  /** What it does between its start and its end; one very long thought unless told otherwise. */
  constructor(
    between: (publishEvent: (event: HarnessEvent) => void) => Promise<void> = async (
      publishEvent,
    ) =>
      publishEvent({
        data: { blockId: "thinking-1", text: "한".repeat(170_000) },
        type: "reasoning.completed",
      }),
  ) {
    this.#between = between;
  }

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    await this.#between((event) => publish(this.#stream, event));
    publish(this.#stream, { data: { status: "completed" }, type: "run.completed" });
  }

  async interrupt(): Promise<void> {}

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#stream.close();
  }
}

class SteerableHarnessSession implements HarnessSession {
  readonly providerSessionReference = "steerable-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #interrupted = deferred<void>();
  readonly steered: HarnessInput[] = [];
  rejectNextSteer = false;
  unknownNextSteer = false;

  async execute(_turn: HarnessRunInput): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    await this.#interrupted.promise;
    publish(this.#stream, { data: { status: "interrupted" }, type: "run.interrupted" });
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    if (this.unknownNextSteer) {
      this.unknownNextSteer = false;
      throw new HarnessSteerDeliveryUnknownError("Steer delivery could not be confirmed");
    }
    if (this.rejectNextSteer) {
      this.rejectNextSteer = false;
      throw new OpensteerError({ code: "conflict", message: "No steerable turn is active" });
    }
    this.steered.push(input.input);
  }

  async interrupt(): Promise<void> {
    this.#interrupted.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#interrupted.resolve();
    this.#stream.close();
  }
}

class FloodHarnessSession implements HarnessSession {
  readonly providerSessionReference = "flood-provider-session";
  readonly #started = deferred<void>();
  readonly #count: number;
  readonly #text: string;
  readonly events = this.#events();

  constructor(count: number, text: string) {
    this.#count = count;
    this.#text = text;
  }

  async *#events(): AsyncGenerator<HarnessEvent> {
    await this.#started.promise;
    yield { data: { status: "running" }, type: "run.started" };
    for (let index = 0; index < this.#count; index++) {
      yield this.#text
        ? { data: { blockId: `block-${index}`, text: this.#text }, type: "reasoning.completed" }
        : { data: { status: "running" }, type: "run.status" };
    }
    yield { data: { inputTokens: 10, outputTokens: 2 }, type: "run.usage" };
    yield { data: { status: "completed" }, type: "run.completed" };
  }

  async execute(): Promise<void> {
    this.#started.resolve();
  }

  async interrupt(): Promise<void> {}
  async resolveRequest(): Promise<void> {}
  async stop(): Promise<void> {}
}

class LargeToolOutputHarnessSession implements HarnessSession {
  readonly providerSessionReference = "large-tool-output-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;

  async execute(): Promise<void> {
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    publish(this.#stream, {
      data: {
        arguments: { command: "produce output" },
        callId: "call-1",
        tool: { name: "shell", namespace: "test" },
      },
      type: "tool.started",
    });
    for (let index = 0; index < 6; index += 1) {
      const prefix = index === 5 ? "NEVER-EMITTED:" : `${index}:`;
      publish(this.#stream, {
        data: { callId: "call-1", text: prefix.padEnd(10 * 1_024, "x") },
        type: "tool.delta",
      });
    }
    publish(this.#stream, {
      data: {
        callId: "call-1",
        isError: false,
        output: { text: "authoritative final output" },
      },
      type: "tool.completed",
    });
    publish(this.#stream, {
      data: {
        arguments: { command: "reuse provider call id" },
        callId: "call-1",
        tool: { name: "shell", namespace: "test" },
      },
      type: "tool.started",
    });
    publish(this.#stream, {
      data: { callId: "call-1", text: "fresh lifecycle" },
      type: "tool.delta",
    });
    publish(this.#stream, {
      data: { callId: "call-1", isError: false, output: { text: "fresh final output" } },
      type: "tool.completed",
    });
    publish(this.#stream, { data: { status: "completed" }, type: "run.completed" });
  }

  async interrupt(): Promise<void> {}
  async resolveRequest(): Promise<void> {}
  async stop(): Promise<void> {
    this.#stream.close();
  }
}

class FakeHarnessSession implements HarnessSession {
  readonly providerSessionReference = "fake-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;

  async execute(_turn: HarnessRunInput): Promise<void> {
    const delivery = { delivery: "must-deliver" as const };
    this.#stream.publish({ data: { status: "running" }, type: "run.started" }, delivery);
    this.#stream.publish(
      {
        data: {
          content: [{ text: "Done", type: "text" }],
          messageId: createId("message"),
        },
        type: "assistant.message",
      },
      delivery,
    );
    this.#stream.publish({ data: { status: "completed" }, type: "run.completed" }, delivery);
  }

  async interrupt(): Promise<void> {}

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#stream.close();
  }
}

/** Completes like FakeHarnessSession and keeps every turn it was handed. */
class RecordingHarnessSession extends FakeHarnessSession {
  readonly turns: HarnessRunInput[] = [];

  override async execute(turn: HarnessRunInput): Promise<void> {
    this.turns.push(turn);
    await super.execute(turn);
  }
}

/** Starts and then holds its turn until interrupted, like an engine mid-task. */
class HeldHarnessSession implements HarnessSession {
  readonly providerSessionReference = "held-provider-session";
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly #released = deferred<void>();

  async execute(_turn: HarnessRunInput): Promise<void> {
    this.#stream.publish(
      { data: { status: "running" }, type: "run.started" },
      { delivery: "must-deliver" },
    );
    await this.#released.promise;
  }

  publish(event: HarnessEvent): void {
    this.#stream.publish(event, { delivery: "must-deliver" });
    if (event.type === "run.completed" || event.type === "run.failed") this.#released.resolve();
  }

  async interrupt(): Promise<void> {
    this.#released.resolve();
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {}

  async stop(): Promise<void> {
    this.#released.resolve();
    this.#stream.close();
  }
}

class ReferenceHarnessSession implements HarnessSession {
  readonly #stream = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
  readonly events: AsyncIterable<HarnessEvent> = this.#stream;
  readonly providerSessionReference: string;
  executions = 0;
  stopped = false;

  constructor(providerSessionReference: string) {
    this.providerSessionReference = providerSessionReference;
  }

  async execute(): Promise<void> {
    this.executions += 1;
    publish(this.#stream, { data: { status: "running" }, type: "run.started" });
    publish(this.#stream, { data: { status: "completed" }, type: "run.completed" });
  }

  async interrupt(): Promise<void> {}
  async resolveRequest(): Promise<void> {}
  async stop(): Promise<void> {
    this.stopped = true;
    this.#stream.close();
  }
}

function steerCommand(
  environmentId: ReturnType<typeof createId<"environment">>,
  input: {
    readonly messageId: ReturnType<typeof createId<"message">>;
    readonly runId: ReturnType<typeof createId<"run">>;
    readonly threadId: ReturnType<typeof createId<"thread">>;
  },
): RunnerCommand {
  return RunnerCommandSchema.parse({
    commandId: createId("command"),
    correlationId: CorrelationIdSchema.parse("steer-test"),
    environmentId,
    input: {
      author: {
        displayName: "User",
        kind: "human",
        principalId: "principal:test",
      },
      content: [{ text: "Steered message", type: "text" }],
      createdAt: new Date().toISOString(),
      kind: "input",
      messageId: input.messageId,
    },
    runId: input.runId,
    threadId: input.threadId,
    type: "run.steer",
  });
}

/** The Agent home folder a command names; these commands work in Agent home. */
function homeFolder(command: { readonly workspace: RunWorkspace }): ComputerFolder {
  if (command.workspace.kind !== "agent-home") throw new Error("Not an Agent home command");
  return command.workspace.folder;
}

function executeCommand(
  environmentId: ReturnType<typeof createId<"environment">>,
  driverKind = "test-driver",
): Extract<RunnerCommand, { type: "run.execute" }> {
  return RunnerCommandSchema.parse({
    workspace: {
      kind: "agent-home",
      folder: { computerId: createId("runner"), path: "/runner/runs/control/workspace" },
    },
    commandId: createId("command"),
    context: {
      accessMode: "full-access",
      personalContext: true,
      personLineage: true,
      assignment: null,
      agentTools: {
        tools: agentTools.filter((tool) => tool.callers.includes("run")).map(({ name }) => name),
        toolsRevision: "test-tools-v1",
        instructions: "Host Opensteer instructions",
        skills: [
          "opensteer:skills",
          "opensteer:plugins",
          "opensteer:computer-use",
          "opensteer:browser",
          "opensteer:computers",
          "opensteer:automations",
          "opensteer:home-setup",
        ],
      },
      runToken: "opaque-agent-tools-token",

      plugins: {
        versions: [],
      },
      bindingGeneration: 3,
      executionLeaseMs: 90_000,

      environmentId,
      harness: {
        config: {},
        driverKind,
        name: "Test harness",
        runtimeRevision: 1,
        sourceId: "test",
        stateKind: "ambient",
      },
      harnessInstanceId: createId("harnessInstance"),
      history: [],
      historyWindow: { byteCount: 2, hasEarlier: false, itemCount: 0 },
      initialContext: null,
      modelSelection: {
        modelId: "test-model",
        options: {},
        providerId: "test-provider",
      },
      providerSessionId: createId("providerSession"),
      providerSessionStateLayout: "thread",
      providerSessionReference: null,
      requestedBy: createId("user"),
      runId: createId("run"),
      threadId: createId("thread"),
      taskPurpose: "task",
      threadState: { previousAssignment: null, previousRun: null },

      machineAccess: { callerMachineName: "cloud-1", machines: [], omittedMachines: 0 },
    },
    correlationId: CorrelationIdSchema.parse("runtime-test"),
    environmentId,
    inputs: [
      {
        author: {
          displayName: "User",
          kind: "human",
          principalId: "principal:test",
        },
        content: [{ text: "Do the work", type: "text" }],
        createdAt: new Date().toISOString(),
        kind: "input",
        messageId: createId("message"),
      },
    ],
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    type: "run.execute",
  }) as Extract<RunnerCommand, { type: "run.execute" }>;
}

function triggerCommand(
  environmentId: ReturnType<typeof createId<"environment">>,
): Extract<RunnerCommand, { type: "trigger.execute" }> {
  const anchorThreadId = createId("thread");
  const occurrenceId = createId("triggerOccurrence");
  const revisionId = createId("triggerRevision");
  const triggerId = createId("trigger");
  return RunnerCommandSchema.parse({
    workspace: {
      kind: "agent-home",
      folder: { computerId: createId("runner"), path: "/runner/runs/control/workspace" },
    },
    commandId: createId("command"),
    context: {
      anchorThreadId,
      browserCdp: null,
      event: {
        id: occurrenceId,
        payload: { action: "test" },
        receivedAt: new Date().toISOString(),
        source: { kind: "manual" },
        trigger: { anchorThreadId, id: triggerId, revisionId },
      },
      executionGeneration: 1,

      mcp: { token: "trigger-mcp-token" },
      occurrenceId,
      revisionId,
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      triggerId,
    },
    correlationId: CorrelationIdSchema.parse("trigger-runtime-test"),
    environmentId,
    type: "trigger.execute",
  }) as Extract<RunnerCommand, { type: "trigger.execute" }>;
}

/**
 * Reconciles the profiles a Run command targets. A Run never creates a profile,
 * so every dispatching test must state the reconciled desired set first.
 */
async function reconcile(
  registry: HarnessRegistry,
  ...commands: readonly Extract<RunnerCommand, { readonly type: "run.execute" }>[]
): Promise<void> {
  await registry.reconcileInstances(
    commands.map(({ context }) => ({ ...context.harness, id: context.harnessInstanceId })),
  );
}

/** One desired profile definition in the shape the Host sends for inspection. */
function harnessDefinition(
  driverKind: ReturnType<typeof HarnessIdSchema.parse>,
  name: string,
  runtimeRevision: number,
) {
  return {
    config: {},
    driverKind,
    id: createId("harnessInstance"),
    name,
    runtimeRevision,
    sourceId: "test",
    stateKind: "ambient" as const,
  };
}

const catalogSelection = ModelSelectionSchema.parse({
  modelId: "test-model",
  options: {},
  providerId: "test-provider",
});

/** A driver whose inspection always succeeds, so tests can assert Runner behavior. */
function catalogDriver(driverKind: ReturnType<typeof HarnessIdSchema.parse>): HarnessDriver {
  return {
    capabilities: fakeHarnessCapabilities,
    configSchema: z.strictObject({}),
    accessModes: fakeHarnessAccessModes,
    sources: fakeHarnessSources,
    create: async (context) => ({
      capabilities: fakeHarnessCapabilities,
      close: async () => undefined,
      instanceId: context.instanceId,
      resumeSession: async () => new FakeHarnessSession(),
      startSession: async () => new FakeHarnessSession(),
    }),
    inspect: async () => ({
      models: [
        {
          displayName: "Test model",
          isDefault: true,
          modelId: catalogSelection.modelId,
          options: [],
          providerId: catalogSelection.providerId,
        },
      ],
      status: "ready" as const,
    }),
    kind: driverKind,
  };
}

function continuationKeyOf(catalog: HarnessInstanceCatalog | undefined): string | undefined {
  return catalog?.status === "ready" ? catalog.continuationIdentity.continuationKey : undefined;
}

function isolatedExecuteCommand(
  command: Extract<RunnerCommand, { readonly type: "run.execute" }>,
): Extract<RunnerCommand, { readonly type: "run.execute" }> {
  return RunnerCommandSchema.parse({
    ...command,
    context: {
      ...command.context,
      harness: { ...command.context.harness, stateKind: "isolated" },
    },
  }) as Extract<RunnerCommand, { readonly type: "run.execute" }>;
}

function updateCommand(
  environmentId: RunnerCommand["environmentId"],
  driverKind: ReturnType<typeof HarnessIdSchema.parse>,
): Extract<RunnerCommand, { readonly type: "harness.update" }> {
  const commandId = createId("command");
  return RunnerCommandSchema.parse({
    commandId,
    correlationId: CorrelationIdSchema.parse(commandId),
    driverKind,
    environmentId,
    type: "harness.update",
  }) as Extract<RunnerCommand, { readonly type: "harness.update" }>;
}

function automaticUpdatesCommand(
  environmentId: RunnerCommand["environmentId"],
  enabled: boolean,
): Extract<RunnerCommand, { readonly type: "harness.automatic-updates.set" }> {
  const commandId = createId("command");
  return RunnerCommandSchema.parse({
    commandId,
    correlationId: CorrelationIdSchema.parse(commandId),
    enabled,
    environmentId,
    type: "harness.automatic-updates.set",
  }) as Extract<RunnerCommand, { readonly type: "harness.automatic-updates.set" }>;
}

function resumedExecuteCommand(
  command: Extract<RunnerCommand, { readonly type: "run.execute" }>,
  providerSessionReference: string,
): Extract<RunnerCommand, { readonly type: "run.execute" }> {
  return RunnerCommandSchema.parse({
    ...command,
    context: {
      ...command.context,
      providerSessionId: createId("providerSession"),
      providerSessionReference,
    },
  }) as Extract<RunnerCommand, { readonly type: "run.execute" }>;
}

/** Runs one turn of `session` and returns the durable events the Runner reported. */
async function eventsOfScriptedRun(
  session: HarnessSession,
  options: {
    readonly interrupt?: true;
    readonly personalContext?: false;
    readonly personLineage?: false;
    readonly resolveRequests?: readonly { requestId: RequestId; response: RequestResponse }[];
  } = {},
) {
  const started = vi.fn(() => session);
  const driver = new FakeHarnessDriver("scripted-driver", started);
  const registry = new HarnessRegistry();
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const runtime = configuredRuntime({ environmentId, registry });
  const messages: RunnerOperationalReport[] = [];
  const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
  try {
    const built = executeCommand(environmentId, "scripted-driver");
    const execute =
      options.personalContext === false || options.personLineage === false
        ? {
            ...built,
            context: {
              ...built.context,
              ...(options.personalContext === false ? { personalContext: false } : {}),
              ...(options.personLineage === false ? { personLineage: false } : {}),
            },
          }
        : built;
    await reconcile(registry, execute);
    await runtime.handleCommand(execute, sink);
    for (const { requestId, response } of options.resolveRequests ?? []) {
      await waitUntil(() =>
        messages.some(
          (message) =>
            message.type === "runner.event" &&
            message.event.type === "request.opened" &&
            message.event.data.request.id === requestId,
        ),
      );
      const commandId = createId("command");
      await expect(
        runtime.handleCommand(
          RunnerCommandSchema.parse({
            commandId,
            correlationId: CorrelationIdSchema.parse(commandId),
            environmentId,
            requestId,
            response,
            runId: execute.context.runId,
            type: "request.resolve",
          }),
          sink,
        ),
      ).resolves.toEqual({ status: "accepted" });
    }
    if (options.interrupt) {
      await waitUntil(() => messages.some((message) => message.type === "runner.live"));
      const interruptId = createId("command");
      await runtime.handleCommand(
        RunnerCommandSchema.parse({
          commandId: interruptId,
          correlationId: CorrelationIdSchema.parse(interruptId),
          environmentId,
          runId: execute.context.runId,
          threadId: execute.context.threadId,
          type: "run.interrupt",
        }),
        sink,
      );
    }
    await waitUntil(() => runtime.activeRunIds().length === 0);
    return messages.flatMap((message) => (message.type === "runner.event" ? [message.event] : []));
  } finally {
    await runtime.close();
  }
}

/**
 * The active test's budget and cancellation end this wait, not a deadline of
 * its own: a busy machine cannot fail a test that is still within budget, and
 * a test that fakes Date can neither stretch the wait nor cut it short.
 */
async function waitUntil(predicate: () => boolean): Promise<void> {
  const signal = getCurrentTest()?.context.signal;
  if (!signal) throw new Error("waitUntil was called outside a test, where no budget bounds it");
  for (;;) {
    signal.throwIfAborted();
    if (predicate()) return;
    await delay(5, signal);
  }
}

const testConnectionFence = RunnerConnectionFenceSchema.parse({
  bootId: `rbt_${randomUUID()}`,
  connectionGeneration: 1,
  connectionId: `rcn_${randomUUID()}`,
  connectionLeaseId: `rls_${randomUUID()}`,
  runnerId: createId("runner"),
});

function grantRuntimeLease(
  runtime: RunnerRuntime,
  command: Extract<RunnerCommand, { readonly type: "run.execute" }>,
  heartbeatSentAt = new Date().toISOString(),
): void {
  runtime.renewLeases({
    ...testConnectionFence,
    heartbeatSentAt,
    leaseMs: command.context.executionLeaseMs,
    runIds: [command.context.runId],
    type: "host.executions.renewed",
  });
}

function runtimeWithLeaseGrants(
  options: Omit<ConstructorParameters<typeof RunnerRuntime>[0], "hostTransport"> &
    Partial<Pick<ConstructorParameters<typeof RunnerRuntime>[0], "hostTransport">>,
  grantLeases = true,
): RunnerRuntime {
  const runtime = new RunnerRuntime({
    journalShutdownDrainMs: 0,
    ...options,
    hostTransport:
      options.hostTransport ??
      createHostTransport({ mode: "development", hostOrigin: new URL("https://host.example") }),
    // These harness sessions and program executors run in memory; native inventory has its own tests.
    containment:
      options.containment ??
      new ExecutionContainment({
        bootId: options.bootId,
        dataDirectory: options.dataDirectory,
        listProcesses: async () => [],
      }),
  });
  const handleCommand = runtime.handleCommand.bind(runtime);
  runtime.handleCommand = async (command, sink) => {
    const decision = await handleCommand(command, sink);
    if (grantLeases && command.type === "run.execute" && decision.status === "accepted") {
      grantRuntimeLease(runtime, command);
    }
    return decision;
  };
  return runtime;
}

type JournalRuntimeOptions = Pick<
  RunnerRuntimeOptions,
  | "automaticEngineUpdates"
  | "backgroundActivityCheckpointMs"
  | "journalShutdownDrainMs"
  | "maxInFlightUnackedEvents"
  | "maxInFlightUnackedBytes"
  | "maxConnectionInFlightEvents"
  | "maxConnectionInFlightBytes"
>;

function configuredRuntime(
  input: JournalRuntimeOptions & {
    readonly attachmentCache?: AttachmentCache;
    readonly hostTransport?: ConstructorParameters<typeof RunnerRuntime>[0]["hostTransport"];
    readonly pluginSync?: ConstructorParameters<typeof RunnerRuntime>[0]["pluginSync"];
    readonly containment?: ConstructorParameters<typeof RunnerRuntime>[0]["containment"];
    readonly manualLeaseGrants?: boolean;
    readonly deploymentShape?: ConstructorParameters<typeof RunnerRuntime>[0]["deploymentShape"];
    readonly environmentId: ReturnType<typeof createId<"environment">>;
    readonly logger?: ConstructorParameters<typeof RunnerRuntime>[0]["logger"];
    readonly machineAccess?: ConstructorParameters<typeof RunnerRuntime>[0]["machineAccess"];
    readonly maxJournalMemoryBytes?: number;
    readonly executionClock?: ManualClock;
    readonly memoryKills?: ConstructorParameters<typeof RunnerRuntime>[0]["memoryKills"];
    readonly engineKilled?: ConstructorParameters<typeof RunnerRuntime>[0]["engineKilled"];
    readonly enginesStartingAtOnce?: number;
    readonly mode?: ConstructorParameters<typeof RunnerRuntime>[0]["mode"];
    readonly networkSecrets?: readonly string[];
    readonly privateStateDirectory?: string;
    readonly registry: HarnessRegistry;
    readonly stopTimings?: ConstructorParameters<typeof RunnerRuntime>[0]["stopTimings"];
    readonly workspacePrepare?: ConstructorParameters<
      typeof RunnerRuntime
    >[0]["agentHome"]["prepare"];
    readonly watchSupervisor?: ConstructorParameters<typeof RunnerRuntime>[0]["watchSupervisor"];
  },
): RunnerRuntime {
  return runtimeWithLeaseGrants(
    {
      ...(input.attachmentCache ? { attachmentCache: input.attachmentCache } : {}),
      ...(input.hostTransport ? { hostTransport: input.hostTransport } : {}),
      ...(input.pluginSync ? { pluginSync: input.pluginSync } : {}),
      automaticEngineUpdates: input.automaticEngineUpdates,
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      bootId: "boot-control-test",
      browserHarnessExecutable: testBrowserHarnessExecutable,
      deploymentShape: input.deploymentShape ?? testDeploymentShape,
      environmentId: input.environmentId,
      harnesses: input.registry,
      ...(input.containment ? { containment: input.containment } : {}),
      ...(input.logger ? { logger: input.logger } : {}),
      ...(input.machineAccess ? { machineAccess: input.machineAccess } : {}),
      ...(input.memoryKills ? { memoryKills: input.memoryKills } : {}),
      ...(input.stopTimings ? { stopTimings: input.stopTimings } : {}),
      ...(input.engineKilled ? { engineKilled: input.engineKilled } : {}),
      ...(input.enginesStartingAtOnce
        ? { enginesStartingAtOnce: input.enginesStartingAtOnce }
        : {}),
      ...(input.maxJournalMemoryBytes === undefined
        ? {}
        : { maxJournalMemoryBytes: input.maxJournalMemoryBytes }),
      ...(input.executionClock ? { executionClock: input.executionClock } : {}),
      backgroundActivityCheckpointMs: input.backgroundActivityCheckpointMs,
      journalShutdownDrainMs: input.journalShutdownDrainMs ?? 0,
      maxInFlightUnackedEvents: input.maxInFlightUnackedEvents,
      maxInFlightUnackedBytes: input.maxInFlightUnackedBytes,
      maxConnectionInFlightEvents: input.maxConnectionInFlightEvents,
      maxConnectionInFlightBytes: input.maxConnectionInFlightBytes,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      ...(input.networkSecrets === undefined ? {} : { networkSecrets: input.networkSecrets }),
      dataDirectory: dirname(input.privateStateDirectory ?? testPrivateStateRoot),
      privateStateDirectory: input.privateStateDirectory ?? testPrivateStateRoot,
      projectContinuationIdentity,
      ...(input.watchSupervisor ? { watchSupervisor: input.watchSupervisor } : {}),
      agentHome: {
        folder: async ({ path }: { readonly path: string }) => path,
        prepare:
          input.workspacePrepare ??
          (async () => ({
            instructions: undefined,
            path: "/runner/runs/control/workspace",
          })),
      },
    },
    !input.manualLeaseGrants,
  );
}

type RunnerEvent = Extract<RunnerOperationalReport, { type: "runner.event" }>["event"];

async function journalRuntime(executionClock?: ManualClock, options?: JournalRuntimeOptions) {
  const root = await mkdtemp(join(testPrivateStateRoot, "journal-"));
  const environmentId = createId("environment");
  const registry = new HarnessRegistry();
  const session = new HeldHarnessSession();
  registry.registerDriver(new FakeHarnessDriver("test-driver", () => session));
  const execute = executeCommand(environmentId);
  const runtime = configuredRuntime({
    ...options,
    environmentId,
    maxJournalMemoryBytes: 0,
    privateStateDirectory: root,
    registry,
    ...(executionClock ? { executionClock } : {}),
  });
  await reconcile(registry, execute);
  return {
    attachAnswer(nextOrdinal: number): Parameters<RunnerRuntime["attach"]>[0] {
      runtime.attachInventory();
      return {
        ...testConnectionFence,
        leaseMs: execute.context.executionLeaseMs,
        results: [{ nextOrdinal, runId: execute.context.runId, status: "attached" }],
        type: "host.executions.attached",
      };
    },
    directory: join(root, "run-journals"),
    execute,
    runtime,
    session,
    close: async () => {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}

function journalHostSession(
  runtime: RunnerRuntime,
  sink: CausallyOrderedRunnerSink,
  environmentId: ReturnType<typeof createId<"environment">>,
): AgentsWorkSession {
  return new AgentsWorkSession({
    agents: { runtime },
    hostTransport: createHostTransport({
      hostOrigin: new URL("http://localhost"),
      mode: "development",
    }),
    environmentId: () => environmentId,
    fail: (reason) => {
      throw new Error(reason);
    },
    fence: new RunnerConnectionFenceLedger(),
    heartbeatNow: () => undefined,
    signal: new AbortController().signal,
    sink,
  });
}

async function writeWorkspaceSkill(workspacePath: string, name: string): Promise<void> {
  const directory = join(workspacePath, "skills", name);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: Workspace skill.\n---\n`,
  );
}

function hasEvent(
  messages: readonly RunnerOperationalReport[],
  type: HarnessEvent["type"],
): boolean {
  return messages.some((message) => message.type === "runner.event" && message.event.type === type);
}

function eventCount(
  messages: readonly RunnerOperationalReport[],
  type: HarnessEvent["type"],
): number {
  return messages.filter(
    (message) => message.type === "runner.event" && message.event.type === type,
  ).length;
}

function publish(stream: BoundedEventStream<HarnessEvent>, event: HarnessEvent): void {
  stream.publish(event, { delivery: "must-deliver" });
}

function deferred<Value>(): {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
} {
  let resolvePromise!: (value: Value) => void;
  const promise = new Promise<Value>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}
import { mkdtempSync } from "node:fs";
import { stat } from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

it("invalidates warm engines when the pinned package set changes, regardless of order", () => {
  const context = executeCommand(createId("environment")).context;
  const input = {
    context,
    attachmentDirectory: null,
    baseEnvironment: {},
    instructions: null,
    machineAccessLaunch: "",
    mcpServersRevision: 0,
    providerSessionReference: null,
    skills: undefined,
    homeSkillsDigest: "",
    pluginsDigest: "[]",
    workspacePath: "/workspace",
    writableRoots: ["/workspace"],
  };
  const first = { pluginId: "a", name: "alpha", digest: "a".repeat(64) };
  const second = { pluginId: "b", name: "beta", digest: "b".repeat(64) };
  context.plugins.versions = [first, second];
  const before = warmEngineKey(input);
  context.plugins.skillPolicy = { revision: 1, disabledFullNames: [] };
  expect(warmEngineKey(input)).not.toBe(before);
  delete context.plugins.skillPolicy;
  context.plugins.versions = [second, first];
  expect(warmEngineKey(input)).toBe(before);
  context.plugins.versions = [{ ...first, digest: "c".repeat(64) }, second];
  expect(warmEngineKey(input)).not.toBe(before);
  const current = warmEngineKey(input);
  // The revision names the Host's whole inventory, guide and skills.
  context.agentTools.instructions = "Rephrased";
  expect(warmEngineKey(input)).not.toBe(current);
  context.agentTools.toolsRevision = "changed-tools";
  expect(warmEngineKey(input)).not.toBe(current);
});

it("stops app servers on primary connection loss and Runner shutdown", async () => {
  const runtime = configuredRuntime({
    environmentId: createId("environment"),
    registry: new HarnessRegistry(),
  });
  const stopAll = vi.spyOn(runtime.appServers, "stopAll");
  try {
    await runtime.connectionLost({ send: async () => undefined });
    expect(stopAll).toHaveBeenCalledTimes(1);
  } finally {
    await runtime.close();
  }
  expect(stopAll).toHaveBeenCalledTimes(2);
});

it("starts a Run with a missing plugin and names it in the engine's notice", async () => {
  const registry = new HarnessRegistry();
  const driver = new FakeHarnessDriver("test-driver", () => new FakeHarnessSession());
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const digest = "f".repeat(64);
  command.context.plugins.versions = [{ digest, pluginId: "missing", name: "research" }];
  const ensure = vi.fn();
  const fetch = vi.fn();
  const runtime = configuredRuntime({
    environmentId,
    registry,
    hostTransport: {
      ...createHostTransport({ mode: "development", hostOrigin: new URL("https://host.example") }),
      fetch,
    },
    pluginSync: { apply: vi.fn(), ensure, close: vi.fn(async () => undefined) },
  });
  try {
    await reconcile(registry, command);
    await runtime.handleCommand(command, { send: async () => undefined });
    await waitUntil(() => runtime.activeRunIds().length === 0);
    expect(ensure).toHaveBeenCalledExactlyOnceWith(digest);
    expect(fetch).not.toHaveBeenCalled();
    expect(driver.context?.machineAccessNotice).toContain(
      "\n\nPlugins still downloading to this computer and unavailable in this Run: research. Their skills and files will be available in a later Run.",
    );
    expect(driver.context?.skills?.skills.some((skill) => skill.plugin === "research")).toBe(false);
  } finally {
    await runtime.close();
  }
});

it("retains a plugin through the Run and its idle warm engine until disposal", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runtime-warm-plugin-"));
  const file = { path: "data.txt", mode: 0o600, bytes: Buffer.from("plugin") };
  const digest = pluginSnapshotDigest([file]);
  const directory = await fetchPluginPackage({
    stateDirectory,
    digest,
    fetchSnapshot: async () => [
      { path: file.path, mode: file.mode, content: file.bytes.toString("base64") },
    ],
  });
  const entered = deferred<void>();
  const finish = deferred<void>();
  class WarmSession extends FakeHarnessSession {
    readonly engineProcess = "shared";
    async releaseForReuse() {
      return true;
    }
    override async execute(turn: HarnessRunInput) {
      entered.resolve();
      await finish.promise;
      await super.execute(turn);
    }
  }
  const session = new WarmSession();
  const stop = vi.spyOn(session, "stop");
  const driver = new FakeHarnessDriver("test-driver", () => session);
  const create = driver.create.bind(driver);
  driver.create = async (input) => {
    const adapter = await create(input);
    return { ...adapter, capabilities: { ...adapter.capabilities, warmReuse: true } };
  };
  const registry = new HarnessRegistry();
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  command.context.plugins.versions = [{ pluginId: "p", name: "plugin", digest }];
  const runtime = configuredRuntime({
    containment: new ExecutionContainment({
      bootId: "boot-plugin-test",
      dataDirectory: stateDirectory,
      listProcesses: async () => [],
    }),
    environmentId,
    privateStateDirectory: stateDirectory,
    registry,
  });
  const afterRetention = Date.now() + 31 * 24 * 60 * 60 * 1000;
  try {
    try {
      await reconcile(registry, command);
      await runtime.handleCommand(command, { send: async () => undefined });
      await withTimeout(entered.promise, 2_000, {
        timeoutError: () => new Error("The engine did not start"),
      });
      await prunePluginCache(stateDirectory, afterRetention);
      expect(await readFile(join(directory, file.path))).toEqual(file.bytes);
      finish.resolve();
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(stop).not.toHaveBeenCalled();
      await prunePluginCache(stateDirectory, afterRetention);
      expect(await readFile(join(directory, file.path))).toEqual(file.bytes);
    } finally {
      finish.resolve();
      await runtime.close();
    }
    expect(stop).toHaveBeenCalledTimes(1);
    await prunePluginCache(stateDirectory, afterRetention);
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

it("tells its person in plain words that the computer's disk is full", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-disk-full-"));
  const environmentId = createId("environment");
  const { command } = commandWithRequiredAttachment(environmentId);
  const messages: RunnerOperationalReport[] = [];
  const registry = new HarnessRegistry();
  const driver = new FakeHarnessDriver("test-driver", () => new FakeHarnessSession());
  Object.defineProperty(driver, "capabilities", {
    value: { ...fakeHarnessCapabilities, messageAttachments: {} },
  });
  registry.registerDriver(driver);
  const hostTransport = createHostTransport({
    mode: "development",
    hostOrigin: new URL("https://host.example"),
  });
  const full = Object.assign(new Error(`ENOSPC: no space left on device, mkdir '${root}'`), {
    code: "ENOSPC",
  });
  const runtime = configuredRuntime({
    environmentId,
    registry,
    attachmentCache: new AttachmentCache({
      root: join(root, "cache"),
      hostTransport: { ...hostTransport, request: () => Promise.reject(full) },
    }),
  });
  try {
    await reconcile(registry, command);
    await runtime.handleCommand(command, { send: async (message) => void messages.push(message) });
    await waitUntil(() => hasEvent(messages, "run.failed"));
    const said = JSON.stringify(messages);
    expect(said).toContain("This computer's disk is full. Free some space on it.");
    expect(said).not.toContain("ENOSPC");
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("reports the pre-start step and classified Host failure without exposing the Run token", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-pre-start-"));
  const hostTransport = createHostTransport({
    mode: "development",
    hostOrigin: new URL("https://host.example"),
  });
  const environmentId = createId("environment");
  const { command, route } = commandWithRequiredAttachment(environmentId);
  const messages: RunnerOperationalReport[] = [];
  const errorLog = vi.fn();
  const request = vi.fn(async () => {
    throw new HostTransportError({
      kind: "unreachable",
      code: "ECONNREFUSED",
      method: "GET",
      origin: hostTransport.origin.origin,
      route,
    });
  });
  const cache = new AttachmentCache({
    root: join(root, "cache"),
    hostTransport: { ...hostTransport, request },
  });
  const registry = new HarnessRegistry();
  const driver = new FakeHarnessDriver("test-driver", () => new FakeHarnessSession());
  Object.defineProperty(driver, "capabilities", {
    value: { ...fakeHarnessCapabilities, messageAttachments: {} },
  });
  registry.registerDriver(driver);
  const runtime = configuredRuntime({
    environmentId,
    registry,
    attachmentCache: cache,
    logger: { error: errorLog, info: vi.fn() },
  });
  try {
    await reconcile(registry, command);
    await runtime.handleCommand(command, { send: async (message) => void messages.push(message) });
    await waitUntil(() => hasEvent(messages, "run.failed"));
    const detail = `Host https://host.example could not be reached for GET ${route} (ECONNREFUSED); nothing was sent.`;
    expect(messages).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "run.failed",
          data: expect.objectContaining({
            message: `Preparing attachments: ${detail}`,
            retryable: false,
          }),
        }),
      }),
    );
    expect(driver.context).toBeUndefined();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      route,
      expect.objectContaining({
        headers: { authorization: `Bearer ${command.context.runToken}` },
      }),
    );
    expect(errorLog).toHaveBeenCalledWith(
      "Run preparation failed",
      expect.objectContaining({
        step: "Preparing attachments",
        kind: "unreachable",
        code: "ECONNREFUSED",
        method: "GET",
        route,
        detail,
        runId: command.context.runId,
      }),
    );
    expect(JSON.stringify([messages, errorLog.mock.calls])).not.toContain(command.context.runToken);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("aborts a stalled attachment when plugin preparation fails and reports the original step", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-preparation-abort-"));
  const environmentId = createId("environment");
  const { command, route } = commandWithRequiredAttachment(environmentId);
  const downloading = deferred<AbortSignal>();
  const draining = deferred<void>();
  const finishDownload = deferred<void>();
  const cache = new AttachmentCache({
    root: join(root, "cache"),
    hostTransport: {
      ...createHostTransport({ mode: "development", hostOrigin: new URL("https://host.example") }),
      request: async (path, options) => {
        expect(path).toBe(route);
        const signal = options!.signal!;
        downloading.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        draining.resolve();
        await finishDownload.promise;
        signal.throwIfAborted();
        throw new Error("Expected attachment download to be canceled");
      },
    },
  });
  vi.spyOn(pluginCache, "resolveCachedRunPlugins").mockImplementationOnce(async () => {
    await downloading.promise;
    throw new Error("Plugin preparation could not read the cache");
  });
  const registry = new HarnessRegistry();
  const driver = new FakeHarnessDriver("test-driver");
  Object.defineProperty(driver, "capabilities", {
    value: { ...fakeHarnessCapabilities, messageAttachments: {} },
  });
  registry.registerDriver(driver);
  const runtime = configuredRuntime({
    environmentId,
    registry,
    attachmentCache: cache,
    privateStateDirectory: join(root, "state"),
  });
  const messages: RunnerOperationalReport[] = [];
  const failure = "Preparing plugins: Plugin preparation could not read the cache";
  try {
    await reconcile(registry, command);
    await runtime.handleCommand(command, { send: async (message) => void messages.push(message) });
    await withTimeout(draining.promise, 2_000, {
      timeoutError: () => new Error("The stalled attachment was not canceled"),
    });
    expect((await downloading.promise).reason).toMatchObject({ message: failure });
    expect(hasEvent(messages, "run.failed")).toBe(false);
    finishDownload.resolve();
    await waitUntil(() => runtime.activeRunIds().length === 0);
    expect(messages).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "run.failed",
          data: expect.objectContaining({ message: failure }),
        }),
      }),
    );
    expect(await readdir(await cache.directory(command.context.threadId))).toEqual([]);
    expect(driver.context).toBeUndefined();
  } finally {
    finishDownload.resolve();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

function commandWithRequiredAttachment(environmentId: ReturnType<typeof createId<"environment">>) {
  const attachmentId = createId("attachment");
  const command = executeCommand(environmentId);
  const message = command.inputs[0]!;
  message.content.push({
    type: "artifact",
    artifactId: attachmentId,
    mediaType: "text/plain",
    name: "report.txt",
  });
  command.context.attachments = {
    complete: true,
    inventory: [
      {
        id: attachmentId,
        threadId: command.context.threadId,
        messageId: message.messageId,
        createdAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
        width: null,
        height: null,
        uploaderId: command.context.requestedBy,
        mediaType: "text/plain",
        name: "report.txt",
        state: "ready",
        kind: "file",
        sizeBytes: 1,
        sha256: "a".repeat(64),
      },
    ],
  };
  return { command, route: `/v1/runner/attachments/${attachmentId}/content` };
}

it("creates the attachment directory before launch and drains file work before Run cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-files-"));
  const cache = new AttachmentCache({
    root: join(root, "cache"),
    hostTransport: createHostTransport({
      mode: "development",
      hostOrigin: new URL("http://localhost"),
    }),
  });
  const registry = new HarnessRegistry();
  const session = new HeldHarnessSession();
  const driver = new FakeHarnessDriver("test-driver", () => session);
  Object.defineProperty(driver, "capabilities", {
    value: {
      ...fakeHarnessCapabilities,
      messageAttachments: {},
    },
  });
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const runtime = configuredRuntime({ environmentId, registry, attachmentCache: cache });
  await reconcile(registry, command);
  try {
    await runtime.handleCommand(command, { send: async () => undefined });
    await vi.waitFor(() => expect(driver.context).toBeDefined(), { timeout: 2_000 });
    const directory = driver.context!.attachmentDirectory!;
    expect((await stat(directory)).isDirectory()).toBe(true);
    const execution = {
      runId: command.context.runId,
      bindingGeneration: command.context.bindingGeneration,
    };
    await expect(
      runtime.withRunFiles(
        { ...execution, bindingGeneration: execution.bindingGeneration + 1 },
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow("execution has ended");
    const entered = deferred<void>();
    const transfer = runtime.withRunFiles(
      execution,
      new AbortController().signal,
      async (access) => {
        entered.resolve();
        await new Promise<void>((resolve) =>
          access.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        access.signal.throwIfAborted();
      },
    );
    const rejected = expect(transfer).rejects.toThrow();
    await entered.promise;
    await runtime.close();
    await rejected;
    expect((await stat(directory)).isDirectory()).toBe(true);
    await expect(
      runtime.withRunFiles(execution, new AbortController().signal, async () => undefined),
    ).rejects.toThrow("execution has ended");
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "sends a file by a relative path from the Run's own folder, never from Agent home without personal context (personal context: %s)",
  async (personalContext) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runtime-run-files-")));
    const agentHome = join(root, "agent-home");
    await mkdir(agentHome);
    await writeFile(join(agentHome, "AGENTS.md"), "the person's own instructions");
    const cache = new AttachmentCache({
      root: join(root, "cache"),
      hostTransport: createHostTransport({
        mode: "development",
        hostOrigin: new URL("http://localhost"),
      }),
    });
    const registry = new HarnessRegistry();
    const driver = new FakeHarnessDriver("claude", () => new HeldHarnessSession());
    Object.defineProperty(driver, "capabilities", {
      value: {
        ...fakeHarnessCapabilities,
        messageAttachments: { darwinIsolatedServiceSandbox: true },
      },
    });
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const base = executeCommand(environmentId, "claude");
    const command = {
      ...base,
      workspace: { kind: "agent-home" as const, folder: { ...homeFolder(base), path: agentHome } },
      context: { ...base.context, personalContext },
    };
    const runtime = configuredRuntime({
      environmentId,
      registry,
      attachmentCache: cache,
      workspacePrepare: async () => ({ instructions: undefined, path: agentHome }),
    });
    const files = new RunFiles({
      dataDirectory: join(root, "private"),
      helperBinary: testNativeFsHelperBinary,
      hostTransport: createHostTransport({
        mode: "development",
        hostOrigin: new URL("http://localhost"),
      }),
    });
    await reconcile(registry, command);
    try {
      await runtime.handleCommand(command, { send: async () => undefined });
      await vi.waitFor(() => expect(driver.context).toBeDefined(), { timeout: 2_000 });
      const execution = {
        runId: command.context.runId,
        bindingGeneration: command.context.bindingGeneration,
      };
      const send = (path: string) =>
        runtime.withRunFiles(execution, new AbortController().signal, async (access) => {
          const source = await files.source(path, access);
          const chunks: Buffer[] = [];
          for await (const chunk of source.body) chunks.push(Buffer.from(chunk as Uint8Array));
          return Buffer.concat(chunks).toString("utf8");
        });
      if (personalContext) {
        await expect(send("AGENTS.md")).resolves.toBe("the person's own instructions");
      } else {
        // A relative path is read from the Run's own folder, where there is no AGENTS.md.
        await expect(send("AGENTS.md")).rejects.toThrow();
        // And Agent home is not one of its roots at all.
        await expect(send(join(agentHome, "AGENTS.md"))).rejects.toThrow(RunFileError);
      }
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

describe("this computer's own view and Stop of its Runs", () => {
  function blockingRuntime() {
    const registry = new HarnessRegistry();
    registry.registerDriver(
      new FakeHarnessDriver("blocking-driver", () => new BlockingHarnessSession()),
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      registry,
    });
    return { environmentId, registry, runtime };
  }

  const started = (messages: readonly RunnerOperationalReport[], runId: string) =>
    messages.some(
      (message) =>
        message.type === "runner.event" &&
        message.event.runId === runId &&
        message.event.type === "run.started",
    );
  const terminals = (messages: readonly RunnerOperationalReport[]) =>
    messages.flatMap((message) =>
      message.type === "runner.event" && message.event.type === "run.interrupted"
        ? [message.event.data]
        : [],
    );

  it("lists a Run while it works and ends it on a local Stop as a plain interrupt", async () => {
    const { environmentId, registry, runtime } = blockingRuntime();
    const execute = executeCommand(environmentId, "blocking-driver");
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const changed = vi.fn();
    runtime.subscribeLocalActivity(changed);
    try {
      await reconcile(registry, execute);
      const before = Date.now();
      await expect(runtime.handleCommand(execute, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => started(messages, execute.context.runId));
      const [activity] = runtime.localActivity();
      expect(runtime.localActivity()).toHaveLength(1);
      expect(activity).toMatchObject({
        runId: execute.context.runId,
        threadId: execute.context.threadId,
        purpose: execute.context.taskPurpose,
        engine: execute.context.harness.name,
      });
      expect(Date.parse(activity!.startedAt)).toBeGreaterThanOrEqual(before - 1);
      expect(changed).toHaveBeenCalled();

      expect(runtime.stopRunLocally(execute.context.runId)).toBe(true);
      expect(runtime.localActivity()).toEqual([]);
      expect(runtime.stopRunLocally(execute.context.runId)).toBe(false);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(terminals(messages)).toEqual([{ status: "interrupted" }]);
    } finally {
      await runtime.close();
    }
  });

  it("replays a local Stop made while the Home was out of reach once it reconnects", async () => {
    const { environmentId, registry, runtime } = blockingRuntime();
    const execute = executeCommand(environmentId, "blocking-driver");
    const online: RunnerOperationalReport[] = [];
    let reachable = true;
    const first: RunnerMessageSink = {
      send: async (message) => {
        if (!reachable) throw new Error("connection lost");
        online.push(message);
      },
    };
    try {
      await reconcile(registry, execute);
      await runtime.handleCommand(execute, first);
      await waitUntil(() => started(online, execute.context.runId));
      reachable = false;
      await runtime.connectionLost(first);

      expect(runtime.stopRunLocally(execute.context.runId)).toBe(true);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(terminals(online)).toEqual([]);

      const committed = online.filter((message) => message.type === "runner.event").length;
      const inventory = runtime.attachInventory();
      expect(inventory).toEqual([
        expect.objectContaining({ runId: execute.context.runId, terminal: true }),
      ]);
      const reconnected: RunnerOperationalReport[] = [];
      await runtime.attach(
        {
          ...testConnectionFence,
          leaseMs: execute.context.executionLeaseMs,
          results: [{ nextOrdinal: committed, runId: execute.context.runId, status: "attached" }],
          type: "host.executions.attached",
        },
        { send: async (message) => void reconnected.push(message) },
      );
      await waitUntil(() => terminals(reconnected).length > 0);
      expect(terminals(reconnected)).toEqual([{ status: "interrupted" }]);
    } finally {
      await runtime.close();
    }
  });
});

it("strips unacknowledged run.retry events and keeps ordinals contiguous on Host rollback", async () => {
  type RunnerEventFrame = Extract<RunnerOperationalReport, { type: "runner.event" }>["event"];
  const registry = new HarnessRegistry();
  const session = new HeldHarnessSession();
  const driver = new FakeHarnessDriver("test-driver", () => session);
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const runtime = configuredRuntime({ environmentId, maxJournalMemoryBytes: 0, registry });
  await reconcile(registry, command);
  const initialEvents: RunnerEventFrame[] = [];
  const initialSink: RunnerMessageSink = {
    send: async (message) => {
      if (message.type === "runner.event") initialEvents.push(message.event);
    },
  };
  const rollbackEvents: RunnerEventFrame[] = [];
  const rollbackSink: RunnerMessageSink = {
    send: async (message) => {
      if (message.type === "runner.event") rollbackEvents.push(message.event);
    },
  };

  try {
    runtime.setHostRunRetryEvents(true);
    await expect(runtime.handleCommand(command, initialSink)).resolves.toEqual({
      status: "accepted",
    });
    await waitUntil(() => initialEvents.some((event) => event.type === "run.started"));
    session.publish({
      data: {
        attempt: 1,
        code: "server_overloaded",
        maxAttempts: 5,
        message: "Selected model is at capacity.",
        status: "retrying",
      },
      type: "run.retry",
    });
    session.publish({
      data: { phase: "turn" },
      type: "run.phase",
    });
    await waitUntil(() => initialEvents.some((event) => event.type === "run.phase"));
    expect(initialEvents.map((event) => [event.ordinal, event.type])).toEqual([
      [0, "run.started"],
      [1, "run.retry"],
      [2, "run.phase"],
    ]);

    // Simulate disconnecting before the new Host acknowledged ordinals >= 1
    // and reconnecting to an older Host without run-retry-v1.
    await runtime.connectionLost(initialSink);
    runtime.setHostRunRetryEvents(false);
    runtime.attachInventory();
    await runtime.attach(
      {
        ...testConnectionFence,
        leaseMs: command.context.executionLeaseMs,
        results: [{ nextOrdinal: 1, runId: command.context.runId, status: "attached" }],
        type: "host.executions.attached",
      },
      rollbackSink,
    );
    await waitUntil(() => rollbackEvents.some((event) => event.type === "run.phase"));

    // Emit another run.retry (must be suppressed) and complete the run.
    session.publish({
      data: {
        attempt: 1,
        maxAttempts: 5,
        message: "Selected model is at capacity.",
        status: "recovered",
      },
      type: "run.retry",
    });
    session.publish({
      data: { status: "completed" },
      type: "run.completed",
    });
    await waitUntil(() => rollbackEvents.some((event) => event.type === "run.completed"));

    expect(rollbackEvents.map((event) => [event.ordinal, event.type])).toEqual([
      [1, "run.phase"],
      [2, "run.completed"],
    ]);
  } finally {
    await runtime.close();
  }
});

it("advertises Antigravity with native prompt steering and native image steering", async () => {
  const registry = createHarnessRegistry(
    harnessKindRecord((kind) => `/opt/fake/${kind}`),
    { nodeExecutable: process.execPath, runtimeCacheDirectory: testPrivateStateRoot },
  );
  const runtime = configuredRuntime({ environmentId: createId("environment"), registry });
  try {
    const drivers = await runtime.harnessDrivers();
    const antigravity = drivers.find(({ driverKind }) => driverKind === "antigravity");
    expect(antigravity).toMatchObject({
      driverKind: "antigravity",
      steering: true,
    });
    if (antigravity && "messageAttachments" in antigravity && antigravity.messageAttachments) {
      expect(antigravity.messageAttachments.nativeImages?.steering).toBe(true);
    }
  } finally {
    await runtime.close();
  }
});

it("redacts named Run environment secrets and suppresses detail on short secrets in Runner fallback errors and logs (X4)", async () => {
  const longSecret = "runner-named-secret-7K9P";
  const shortSecret = "Q7z";
  const logged: Array<{ readonly message: string; readonly details?: Record<string, unknown> }> =
    [];
  const logger = {
    error: (message: string, details?: Record<string, unknown>) => {
      logged.push({ message, ...(details ? { details } : {}) });
    },
    info: () => undefined,
  };

  for (const probe of [
    {
      envKey: "TEST_API_KEY",
      envValue: longSecret,
      errorText: `engine launch threw with ${longSecret}`,
      forbidden: longSecret,
    },
    {
      envKey: "TEST_SHORT_SECRET",
      envValue: shortSecret,
      errorText: `engine launch threw with ${shortSecret}`,
      forbidden: shortSecret,
    },
  ]) {
    vi.stubEnv(probe.envKey, probe.envValue);
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const driverKind = HarnessIdSchema.parse("named-secret-fallback-test");
    const harnessInstanceId = createId("harnessInstance");
    const registry = new HarnessRegistry();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      create: async () => ({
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
        close: async () => undefined,
        instanceId: harnessInstanceId,
        resumeSession: async () => {
          throw new Error(probe.errorText);
        },
        startSession: async () => {
          throw new Error(probe.errorText);
        },
      }),
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      logger,
      registry,
    });
    try {
      const baseCommand = executeCommand(environmentId, driverKind);
      const command = {
        ...baseCommand,
        context: {
          ...baseCommand.context,
          harness: {
            ...baseCommand.context.harness,
            id: harnessInstanceId,
          },
          harnessInstanceId,
        },
      };
      await reconcile(registry, command);
      await runtime.handleCommand(command, sink);
      await waitUntil(() => hasEvent(messages, "run.failed"));
      const failed = messages.find(
        (message): message is Extract<RunnerOperationalReport, { readonly type: "runner.event" }> =>
          message.type === "runner.event" && message.event.type === "run.failed",
      );
      expect(failed?.event.type).toBe("run.failed");
      if (failed?.event.type === "run.failed") {
        expect(failed.event.data.message).not.toContain(probe.forbidden);
      }
      const failedLog = logged.findLast((entry) => entry.message === "run.failed");
      expect(failedLog).toBeDefined();
      expect(String(failedLog?.details?.detail ?? "")).not.toContain(probe.forbidden);
    } finally {
      await runtime.close();
      vi.unstubAllEnvs();
    }
  }
});

it("sanitizes driver-emitted run.failed (message and ownerMessage), run.retry, and logs with the per-Run sanitizer (Y1)", async () => {
  const shortSecret = "Q7z";
  const runOnlySecret = "run-only-secret-9K2M";
  vi.stubEnv("TEST_SHORT_SECRET", shortSecret);
  vi.stubEnv("TEST_RUN_ONLY_TOKEN", runOnlySecret);
  const logged: Array<{ readonly message: string; readonly details?: Record<string, unknown> }> =
    [];
  const logger = {
    error: (message: string, details?: Record<string, unknown>) => {
      logged.push({ message, ...(details ? { details } : {}) });
    },
    info: () => undefined,
  };
  const messages: RunnerOperationalReport[] = [];
  const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
  const registry = new HarnessRegistry();
  const session = new HeldHarnessSession();
  registry.registerDriver(new FakeHarnessDriver("test-driver", () => session));
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const runtime = configuredRuntime({
    environmentId,
    logger,
    registry,
  });
  try {
    runtime.setHostRunRetryEvents(true);
    await reconcile(registry, command);
    await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
    await waitUntil(() => hasEvent(messages, "run.started"));
    session.publish({
      data: {
        attempt: 1,
        code: "server_overloaded",
        maxAttempts: 5,
        message: `Retrying upstream with ${runOnlySecret}`,
        status: "retrying",
      },
      type: "run.retry",
    });
    await waitUntil(() => hasEvent(messages, "run.retry"));
    session.publish({
      data: {
        code: "harness_error",
        message: `synthetic driver failure echoed ${shortSecret}`,
        ownerMessage: `owner diagnostic echoed ${runOnlySecret} and ${shortSecret}`,
        retryable: false,
        status: "failed",
      },
      type: "run.failed",
    });
    await waitUntil(() => hasEvent(messages, "run.failed"));

    const retry = messages.find(
      (message): message is Extract<RunnerOperationalReport, { readonly type: "runner.event" }> =>
        message.type === "runner.event" && message.event.type === "run.retry",
    );
    expect(retry?.event.type).toBe("run.retry");
    if (retry?.event.type === "run.retry") {
      expect(retry.event.data.message).not.toContain(runOnlySecret);
      expect(retry.event.data.message).toContain("[REDACTED]");
    }

    const failed = messages.find(
      (message): message is Extract<RunnerOperationalReport, { readonly type: "runner.event" }> =>
        message.type === "runner.event" && message.event.type === "run.failed",
    );
    expect(failed?.event.type).toBe("run.failed");
    if (failed?.event.type === "run.failed") {
      expect(failed.event.data.code).toBe("harness_error");
      expect(failed.event.data.message).not.toContain(shortSecret);
      expect(failed.event.data.message).not.toContain("Runner operation failed");
      expect(failed.event.data.message).toContain("credential");
      expect(failed.event.data.ownerMessage).not.toContain(shortSecret);
      expect(failed.event.data.ownerMessage).not.toContain(runOnlySecret);
    }

    const failedLog = logged.findLast((entry) => entry.message === "run.failed");
    expect(failedLog).toBeDefined();
    expect(String(failedLog?.details?.detail ?? "")).not.toContain(shortSecret);
    expect(String(failedLog?.details?.detail ?? "")).not.toContain(runOnlySecret);
  } finally {
    await runtime.close();
    vi.unstubAllEnvs();
  }
});

it("keeps ordinary failures visible with NO_PROXY=* and suppresses short-secret detail only on match (Y4)", async () => {
  const shortSecret = "Q7z";
  for (const probe of [
    {
      env: { NO_PROXY: "*", no_proxy: "localhost" },
      errorText: "Executable not found: could not connect to localhost",
      expectSuppressed: false,
    },
    {
      env: { TEST_SHORT_SECRET: shortSecret },
      errorText: "Executable not found at /opt/missing/engine",
      expectSuppressed: false,
    },
    {
      env: { TEST_SHORT_SECRET: shortSecret },
      errorText: `Engine exited after echoing ${shortSecret}`,
      expectSuppressed: true,
    },
  ]) {
    for (const [key, value] of Object.entries(probe.env)) {
      vi.stubEnv(key, value);
    }
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
    const driverKind = HarnessIdSchema.parse("short-secret-visibility-test");
    const harnessInstanceId = createId("harnessInstance");
    const registry = new HarnessRegistry();
    registry.registerDriver({
      ...catalogDriver(driverKind),
      create: async () => ({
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
        close: async () => undefined,
        instanceId: harnessInstanceId,
        resumeSession: async () => {
          throw new Error(probe.errorText);
        },
        startSession: async () => {
          throw new Error(probe.errorText);
        },
      }),
    });
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    try {
      const baseCommand = executeCommand(environmentId, driverKind);
      const command = {
        ...baseCommand,
        context: {
          ...baseCommand.context,
          harness: {
            ...baseCommand.context.harness,
            id: harnessInstanceId,
          },
          harnessInstanceId,
        },
      };
      await reconcile(registry, command);
      await runtime.handleCommand(command, sink);
      await waitUntil(() => hasEvent(messages, "run.failed"));
      const failed = messages.find(
        (message): message is Extract<RunnerOperationalReport, { readonly type: "runner.event" }> =>
          message.type === "runner.event" && message.event.type === "run.failed",
      );
      expect(failed?.event.type).toBe("run.failed");
      if (failed?.event.type === "run.failed") {
        if (probe.expectSuppressed) {
          expect(failed.event.data.message).not.toContain(shortSecret);
          expect(failed.event.data.message).not.toContain("Runner operation failed");
          expect(failed.event.data.message).toContain("credential");
        } else {
          expect(failed.event.data.message).toBe(`Starting AI engine: ${probe.errorText}`);
        }
      }
    } finally {
      await runtime.close();
      vi.unstubAllEnvs();
    }
  }
});

it("caches per-Run redaction context and skips building it on non-diagnostic durable events (Z4)", async () => {
  const runSecret = "z4-cached-secret-8P4V";
  vi.stubEnv("TEST_Z4_API_KEY", runSecret);
  const messages: RunnerOperationalReport[] = [];
  const sink: RunnerMessageSink = { send: async (message) => void messages.push(message) };
  const registry = new HarnessRegistry();
  const session = new HeldHarnessSession();
  registry.registerDriver(new FakeHarnessDriver("test-driver", () => session));
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const runtime = configuredRuntime({ environmentId, registry });
  try {
    runtime.setHostRunRetryEvents(true);
    await reconcile(registry, command);
    await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
    await waitUntil(() => hasEvent(messages, "run.started"));

    let processEnvScans = 0;
    const originalEntries = Object.entries;
    const spy = vi.spyOn(Object, "entries").mockImplementation((value: object) => {
      if (value === process.env) processEnvScans += 1;
      return originalEntries(value);
    });
    try {
      for (let i = 0; i < 5; i++) {
        session.publish({
          data: { content: [{ text: `chunk ${i}`, type: "text" }], messageId: createId("message") },
          type: "assistant.message",
        });
      }
      await waitUntil(
        () =>
          messages.filter(
            (message) =>
              message.type === "runner.event" && message.event.type === "assistant.message",
          ).length === 5,
      );
      expect(processEnvScans).toBe(0);

      session.publish({
        data: {
          attempt: 1,
          maxAttempts: 5,
          message: `retry 1 echoed ${runSecret}`,
          status: "retrying",
        },
        type: "run.retry",
      });
      session.publish({
        data: {
          attempt: 2,
          maxAttempts: 5,
          message: `retry 2 echoed ${runSecret}`,
          status: "retrying",
        },
        type: "run.retry",
      });
      session.publish({
        data: {
          code: "harness_error",
          message: `final failure echoed ${runSecret}`,
          retryable: false,
          status: "failed",
        },
        type: "run.failed",
      });
      await waitUntil(() => hasEvent(messages, "run.failed"));

      // One lazy context build (shortNamedSecrets + networkCredentialSecrets +
      // engineDiagnosticSecrets on process.env = 3 scans), reused across all
      // subsequent retry/failure events and the terminal failure log.
      expect(processEnvScans).toBe(3);
    } finally {
      spy.mockRestore();
    }

    const diagnosticTexts = messages
      .filter(
        (message): message is Extract<RunnerOperationalReport, { readonly type: "runner.event" }> =>
          message.type === "runner.event" &&
          (message.event.type === "run.retry" || message.event.type === "run.failed"),
      )
      .map((message) => JSON.stringify(message.event.data));
    expect(diagnosticTexts).toHaveLength(3);
    for (const text of diagnosticTexts) {
      expect(text).not.toContain(runSecret);
      expect(text).toContain("[REDACTED]");
    }
  } finally {
    await runtime.close();
    vi.unstubAllEnvs();
  }
});

it("preserves harness_session_broken and retryable when resumeSession fails before start", async () => {
  const registry = new HarnessRegistry();
  registry.registerDriver(
    new FakeHarnessDriver("test-driver", () => {
      throw new OpensteerError({
        code: harnessSessionBrokenFailureCode,
        message: "Codex app-server thread/resume failed: no rollout found for thread id dead-1",
        retryable: true,
      });
    }),
  );
  const environmentId = createId("environment");
  const runtime = configuredRuntime({ environmentId, registry });
  const base = executeCommand(environmentId);
  const command = {
    ...base,
    context: {
      ...base.context,
      providerSessionReference: "dead-1",
    },
  };
  const messages: RunnerOperationalReport[] = [];
  await reconcile(registry, command);
  try {
    await runtime.handleCommand(command, {
      send: async (message) => {
        messages.push(message);
      },
    });
    await waitUntil(() => hasEvent(messages, "run.failed"));
    const failed = messages.find(
      (message): message is Extract<RunnerOperationalReport, { readonly type: "runner.event" }> =>
        message.type === "runner.event" && message.event.type === "run.failed",
    );
    expect(failed?.event.data).toMatchObject({
      code: harnessSessionBrokenFailureCode,
      message: expect.stringContaining("no rollout found"),
      retryable: true,
      status: "failed",
    });
  } finally {
    await runtime.close();
  }
});

it("emits runner.run-working after session-bound, gates on Host support, and replays pre-start on reconnect", async () => {
  const gate = deferred<void>();
  let releaseSecond = deferred<void>();
  let runIndex = 0;
  const registry = new HarnessRegistry();
  registry.registerDriver(
    new FakeHarnessDriver("test-driver", () => {
      runIndex += 1;
      const current = runIndex;
      const events = new BoundedEventStream<HarnessEvent>({ maxBytes: 100_000, maxItems: 100 });
      return {
        providerSessionReference: `session-${current}`,
        events,
        execute: async (run) => {
          run.onWorking?.();
          await (current === 1 ? gate.promise : releaseSecond.promise);
          publish(events, { data: { status: "running" }, type: "run.started" });
          publish(events, { data: { status: "completed" }, type: "run.completed" });
          events.close();
        },
        interrupt: async () => undefined,
        resolveRequest: async () => undefined,
        stop: async () => {
          events.close();
        },
      };
    }),
  );
  const environmentId = createId("environment");
  const runtime = configuredRuntime({ environmentId, registry });
  const firstCommand = executeCommand(environmentId);
  await reconcile(registry, firstCommand);
  const initialMessages: RunnerOperationalReport[] = [];
  const reconnectedMessages: RunnerOperationalReport[] = [];
  const initialSink: RunnerMessageSink = {
    send: async (message) => {
      initialMessages.push(message);
    },
  };
  const reconnectedSink: RunnerMessageSink = {
    send: async (message) => {
      reconnectedMessages.push(message);
    },
  };
  try {
    runtime.setHostRunWorking(true);
    await runtime.handleCommand(firstCommand, initialSink);
    await waitUntil(() => initialMessages.some((message) => message.type === "runner.run-working"));
    expect(initialMessages.map((message) => message.type)).toEqual([
      "runner.session-bound",
      "runner.run-working",
    ]);

    // Disconnect before run.started is emitted, then reattach at nextOrdinal = 0:
    // runner.run-working replays because no durable event has been committed yet.
    await runtime.connectionLost(initialSink);
    await runtime.attach(
      {
        ...testConnectionFence,
        leaseMs: 90_000,
        results: [{ nextOrdinal: 0, runId: firstCommand.context.runId, status: "attached" }],
        type: "host.executions.attached",
      },
      reconnectedSink,
    );
    await waitUntil(() =>
      reconnectedMessages.some((message) => message.type === "runner.run-working"),
    );
    expect(reconnectedMessages.map((message) => message.type)).toEqual([
      "runner.session-bound",
      "runner.run-working",
    ]);

    gate.resolve();
    await waitUntil(() => hasEvent(reconnectedMessages, "run.completed"));

    // An older Host that did not advertise acceptsRunWorking never receives runner.run-working.
    const olderHostMessages: RunnerOperationalReport[] = [];
    const olderHostSink: RunnerMessageSink = {
      send: async (message) => {
        olderHostMessages.push(message);
      },
    };
    await runtime.connectionLost(reconnectedSink);
    runtime.setHostRunWorking(false);
    await runtime.attach(
      {
        ...testConnectionFence,
        leaseMs: 90_000,
        results: [],
        type: "host.executions.attached",
      },
      olderHostSink,
    );
    const secondCommand = executeCommand(environmentId);
    await reconcile(registry, secondCommand);
    releaseSecond = deferred<void>();
    await runtime.handleCommand(secondCommand, olderHostSink);
    await waitUntil(() =>
      olderHostMessages.some((message) => message.type === "runner.session-bound"),
    );
    releaseSecond.resolve();
    await waitUntil(() => hasEvent(olderHostMessages, "run.completed"));
    expect(olderHostMessages.some((message) => message.type === "runner.run-working")).toBe(false);
  } finally {
    gate.resolve();
    releaseSecond.resolve();
    await runtime.close();
  }
});

it("writes nothing of its own in Agent home: a task's folder is there once one starts in it, empty", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-agent-home-files-")));
  const homePath = join(root, "home");
  const runnerData = join(root, "runner-data");
  await mkdir(homePath);
  await mkdir(runnerData);
  const manager = new AgentHomeManager(createId("runner"), runnerData);
  const driver = new FakeHarnessDriver("claude");
  const registry = new HarnessRegistry();
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const runtime = configuredRuntime({
    environmentId,
    registry,
    workspacePrepare: (input) => manager.prepare(input),
  });
  const workspace = {
    kind: "agent-home" as const,
    folder: { computerId: manager.computerId, path: homePath },
  };
  const run = async (folder?: string) => {
    const execute = {
      ...executeCommand(environmentId, "claude"),
      workspace,
      ...(folder ? { folder } : {}),
    };
    await reconcile(registry, execute);
    await runtime.handleCommand(execute, { send: async () => undefined });
    await waitUntil(() => runtime.activeRunIds().length === 0);
  };
  try {
    await runtime.observeAgentHomeSettings(async () => undefined, {
      agentHome: workspace.folder,
      signal: new AbortController().signal,
    });
    await run();
    expect(await readdir(homePath)).toEqual([]);
    await run("manager");
    expect(await readdir(homePath, { recursive: true })).toEqual(["manager"]);
  } finally {
    await runtime.close();
    await rm(root, { force: true, recursive: true });
  }
});

it.skipIf(process.platform === "win32")(
  "runs independent preparation and startup steps concurrently",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-concurrency-")));
    const workspacePath = join(root, "workspace");
    const privateStateDirectory = join(root, "private");
    await mkdir(workspacePath, { recursive: true });
    await mkdir(privateStateDirectory, { recursive: true });
    await writeWorkspaceSkill(workspacePath, "parallel-skill");

    const attachmentEntered = deferred<void>();
    const releaseAttachment = deferred<void>();
    const pluginMissingNoticed = deferred<void>();
    const homeSkillsObserved = deferred<void>();

    const attachmentCache = new AttachmentCache({
      root: join(root, "attachments"),
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://127.0.0.1:4310"),
        mode: "development",
      }),
    });
    const originalPrepare = attachmentCache.prepare.bind(attachmentCache);
    vi.spyOn(attachmentCache, "prepare").mockImplementation(async (input) => {
      attachmentEntered.resolve();
      await withTimeout(releaseAttachment.promise, 5_000, {
        timeoutError: () => new Error("Attachment preparation barrier timed out"),
      });
      return originalPrepare(input);
    });

    const cdpEntered = deferred<void>();
    const proxyEntered = deferred<void>();
    const machineAccessEntered = deferred<void>();
    const releaseStartup = deferred<void>();
    const originalCdpStart = BrowserCdpRelay.prototype.start;
    const originalProxyStart = CredentialProxy.prototype.start;
    const cdpStartSpy = vi
      .spyOn(BrowserCdpRelay.prototype, "start")
      .mockImplementation(async function (this: BrowserCdpRelay) {
        cdpEntered.resolve();
        await withTimeout(releaseStartup.promise, 5_000, {
          timeoutError: () => new Error("CDP startup barrier timed out"),
        });
        return originalCdpStart.call(this);
      });
    const proxyStartSpy = vi
      .spyOn(CredentialProxy.prototype, "start")
      .mockImplementation(async function (this: CredentialProxy) {
        proxyEntered.resolve();
        await withTimeout(releaseStartup.promise, 5_000, {
          timeoutError: () => new Error("Proxy startup barrier timed out"),
        });
        return originalProxyStart.call(this);
      });

    const driver = new FakeHarnessDriver("antigravity");
    Object.defineProperty(driver, "capabilities", {
      value: { ...fakeHarnessCapabilities, messageAttachments: {} },
    });
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      attachmentCache,
      environmentId,
      machineAccess: {
        helperBinary: testNativeFsHelperBinary,
        validationHook: {
          execute: async (command) => {
            machineAccessEntered.resolve();
            await withTimeout(releaseStartup.promise, 5_000, {
              timeoutError: () => new Error("Machine access startup barrier timed out"),
            });
            return harnessLaunchValidationHook.execute(command);
          },
        },
      },
      pluginSync: {
        apply: () => undefined,
        close: async () => undefined,
        ensure: () => pluginMissingNoticed.resolve(),
      },
      privateStateDirectory,
      registry,
      workspacePrepare: async () => ({ instructions: undefined, path: workspacePath }),
    });
    runtime.observeAgentHomeSkills(async () => {
      homeSkillsObserved.resolve();
    });

    try {
      const base = executeCommand(environmentId, "antigravity");
      const command = RunnerCommandSchema.parse({
        ...base,
        workspace: {
          kind: "agent-home",
          folder: { ...homeFolder(base), path: workspacePath },
        },
        context: {
          ...base.context,
          attachments: { complete: true, inventory: [] },
          machineAccess: {
            callerMachineName: "Tim's MacBook Pro",
            machines: [
              {
                alias: "office-mac",
                commands: true,
                forwarding: true,
                fullDiskAccess: true,
                hostPublicKey:
                  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
                lastSeenAt: new Date().toISOString(),
                name: "Office Mac",
                platform: "darwin",
                runnerId: createId("runner"),
                shares: [],
                status: "online",
              },
            ],
            omittedMachines: 0,
          },
          plugins: {
            versions: [{ digest: "a".repeat(64), name: "uncached-plugin", pluginId: "uncached" }],
          },
        },
      }) as Extract<RunnerCommand, { type: "run.execute" }>;
      await reconcile(registry, command);
      const messages: RunnerOperationalReport[] = [];
      await expect(
        runtime.handleCommand(command, {
          send: async (message) => void messages.push(message),
        }),
      ).resolves.toEqual({ status: "accepted" });

      // Preparation concurrency: plugin resolution and home-skills scan finish while
      // attachment preparation is still blocked at its barrier.
      await withTimeout(attachmentEntered.promise, 5_000, {
        timeoutError: () => new Error("Attachment prepare never entered"),
      });
      await withTimeout(
        Promise.all([pluginMissingNoticed.promise, homeSkillsObserved.promise]),
        5_000,
        {
          timeoutError: () =>
            new Error(
              "Plugin resolution and home skills scan did not run concurrently with attachments",
            ),
        },
      );
      releaseAttachment.resolve();

      // Startup concurrency: CDP relay, credential proxy, and machine-access setup all enter
      // before any of them resolves.
      await withTimeout(
        Promise.all([cdpEntered.promise, proxyEntered.promise, machineAccessEntered.promise]),
        5_000,
        {
          timeoutError: () =>
            new Error(
              "Browser relay, credential proxy, and machine access setup did not start concurrently",
            ),
        },
      );
      releaseStartup.resolve();

      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(hasEvent(messages, "run.completed")).toBe(true);
    } finally {
      releaseAttachment.resolve();
      releaseStartup.resolve();
      cdpStartSpy.mockRestore();
      proxyStartSpy.mockRestore();
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "tears down already-started relays and machine access when a concurrent startup branch rejects",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-partial-fail-")));
    const workspacePath = join(root, "workspace");
    const privateStateDirectory = join(root, "private");
    await mkdir(workspacePath, { recursive: true });
    await mkdir(privateStateDirectory, { recursive: true });

    let startedCdpUrl: string | undefined;
    let startedMachineAccessDir: string | undefined;
    const cdpStarted = deferred<void>();
    const machineAccessProbed = deferred<void>();
    const originalCdpStart = BrowserCdpRelay.prototype.start;
    const cdpStartSpy = vi
      .spyOn(BrowserCdpRelay.prototype, "start")
      .mockImplementation(async function (this: BrowserCdpRelay) {
        const url = await originalCdpStart.call(this);
        startedCdpUrl = url;
        cdpStarted.resolve();
        return url;
      });
    const cdpCloseSpy = vi.spyOn(BrowserCdpRelay.prototype, "close");
    const proxyStartSpy = vi
      .spyOn(CredentialProxy.prototype, "start")
      .mockImplementation(async () => {
        await withTimeout(Promise.all([cdpStarted.promise, machineAccessProbed.promise]), 3_000, {
          timeoutError: () =>
            new Error("Sibling startup branches did not start before simulated failure"),
        });
        throw new Error("Simulated credential proxy bind failure");
      });

    const driver = new FakeHarnessDriver("antigravity");
    const registry = new HarnessRegistry();
    registry.registerDriver(driver);
    const environmentId = createId("environment");
    const runtime = configuredRuntime({
      environmentId,
      machineAccess: {
        helperBinary: testNativeFsHelperBinary,
        validationHook: {
          execute: async (command) => {
            const firstPathEntry = command.environment.PATH?.split(":")[0];
            if (firstPathEntry) startedMachineAccessDir = dirname(firstPathEntry);
            try {
              const result = await harnessLaunchValidationHook.execute(command);
              if (command.arguments.includes("ssh-proxy")) machineAccessProbed.resolve();
              return result;
            } catch (error) {
              machineAccessProbed.resolve();
              throw error;
            }
          },
        },
      },
      privateStateDirectory,
      registry,
      workspacePrepare: async () => ({ instructions: undefined, path: workspacePath }),
    });

    try {
      const base = executeCommand(environmentId, "antigravity");
      const command = RunnerCommandSchema.parse({
        ...base,
        context: {
          ...base.context,
          machineAccess: {
            callerMachineName: "Tim's MacBook Pro",
            machines: [
              {
                alias: "office-mac",
                commands: true,
                forwarding: true,
                fullDiskAccess: true,
                hostPublicKey:
                  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
                lastSeenAt: new Date().toISOString(),
                name: "Office Mac",
                platform: "darwin",
                runnerId: createId("runner"),
                shares: [],
                status: "online",
              },
            ],
            omittedMachines: 0,
          },
        },
      }) as Extract<RunnerCommand, { type: "run.execute" }>;
      await reconcile(registry, command);
      const messages: RunnerOperationalReport[] = [];
      await runtime.handleCommand(command, {
        send: async (message) => void messages.push(message),
      });

      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(messages).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "run.failed",
            data: expect.objectContaining({
              message: expect.stringContaining(
                "Starting local proxy: Simulated credential proxy bind failure",
              ),
            }),
          }),
        }),
      );
      expect(cdpCloseSpy).toHaveBeenCalled();
      expect(startedCdpUrl).toBeTruthy();
      expect(startedMachineAccessDir).toBeTruthy();
      // The machine-access launch directory created by the sibling branch was cleaned up.
      expect(existsSync(startedMachineAccessDir!)).toBe(false);
    } finally {
      cdpStartSpy.mockRestore();
      cdpCloseSpy.mockRestore();
      proxyStartSpy.mockRestore();
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  },
);

it("does not block Run startup on hanging or rejecting skill and settings observers", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-observers-")));
  const workspacePath = join(root, "workspace");
  const privateStateDirectory = join(root, "private");
  await mkdir(workspacePath, { recursive: true });
  await mkdir(privateStateDirectory, { recursive: true });
  await writeWorkspaceSkill(workspacePath, "observed-skill");

  const driver = new FakeHarnessDriver("antigravity");
  const registry = new HarnessRegistry();
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const errors: string[] = [];
  const runtime = configuredRuntime({
    environmentId,
    logger: {
      error: (message) => void errors.push(message),
      info: () => undefined,
    },
    privateStateDirectory,
    registry,
    workspacePrepare: async () => ({ instructions: undefined, path: workspacePath }),
  });

  const holdObservers = deferred<void>();
  let skillCalls = 0;
  let settingsCalls = 0;
  runtime.observeAgentHomeSkills(async () => {
    skillCalls += 1;
    await withTimeout(holdObservers.promise, 10_000, {
      timeoutError: () => new Error("Held skill observer timed out"),
    });
  });
  await runtime.observeAgentHomeSettings(async () => {
    settingsCalls += 1;
    await withTimeout(holdObservers.promise, 10_000, {
      timeoutError: () => new Error("Held settings observer timed out"),
    });
  });

  try {
    const messages: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => void messages.push(message),
    };
    const runWithHome = async () => {
      const before = messages.length;
      const base = executeCommand(environmentId, "antigravity");
      const command = RunnerCommandSchema.parse({
        ...base,
        workspace: {
          kind: "agent-home",
          folder: { ...homeFolder(base), path: workspacePath },
        },
      }) as Extract<RunnerCommand, { type: "run.execute" }>;
      await reconcile(registry, command);
      await runtime.handleCommand(command, sink);
      await waitUntil(() => runtime.activeRunIds().length === 0);
      return messages.slice(before);
    };

    // Both observers remain pending throughout the entire Run, yet startup and completion proceed.
    const firstMessages = await runWithHome();
    expect(hasEvent(firstMessages, "run.completed")).toBe(true);
    expect(skillCalls).toBeGreaterThanOrEqual(1);
    expect(settingsCalls).toBeGreaterThanOrEqual(1);
    holdObservers.resolve();

    // Rejecting observers are caught safely and logged without failing the Run.
    runtime.observeAgentHomeSkills(async () => {
      throw new Error("skill observer boom");
    });
    await runtime.observeAgentHomeSettings(async () => {
      throw new Error("settings observer boom");
    });
    const secondMessages = await runWithHome();
    expect(hasEvent(secondMessages, "run.completed")).toBe(true);
    await waitUntil(() => errors.includes("Failed to report Agent home skills"));
  } finally {
    holdObservers.resolve();
    await runtime.close();
    await rm(root, { force: true, recursive: true });
  }
});

it("does no placement sampling or logging when PCC workers are switched off", async () => {
  const client = new PccClient("test");
  vi.spyOn(client, "status").mockResolvedValue({
    available: true,
    limit: 0,
    active: 0,
    ready: 3,
    expiresAt: null,
    now: new Date().toISOString(),
    layout: { readWrite: [], readOnly: [], private: [] },
    limits: { maxAgeSeconds: 7200, maxWaitSeconds: 10, defaultLeaseSeconds: 300 },
    worker: { memoryMiB: 8192 },
  });
  const pool = new WorkerPlacement(client);
  vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
  vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
  vi.spyOn(pool, "sweep").mockResolvedValue();
  const place = vi.spyOn(pool, "place");
  const containment = new ExecutionContainment({
    bootId: "boot-test",
    dataDirectory: dirname(testPrivateStateRoot),
    listProcesses: async () => [],
  });
  const directory = vi.spyOn(containment, "groupDirectory");
  const registry = new HarnessRegistry();
  registry.registerDriver(new FakeHarnessDriver("test-driver", () => new FakeHarnessSession()));
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const info = vi.fn();
  const runtime = configuredRuntime({
    environmentId,
    registry,
    containment,
    logger: { info, error: vi.fn() },
  });
  try {
    await reconcile(registry, command);
    await runtime.handleCommand(command, { send: async () => undefined });
    await waitUntil(() => runtime.activeRunIds().length === 0);
    expect(client.status).toHaveBeenCalledOnce();
    expect(place).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith("run.measurements", expect.anything());
  } finally {
    await runtime.close();
  }
});

it("gives a placed run dedicated launch, worker facts and no reusable engine", async () => {
  vi.stubEnv("PCC_PRIVATE_DIR", tmpdir());
  const pool = new WorkerPlacement(new PccClient("test"));
  vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
  vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
  vi.spyOn(pool, "enabled").mockReturnValue(true);
  const sweep = vi.spyOn(pool, "sweep").mockResolvedValue();
  const finish = vi.fn(async () => ({ oom: false }));
  const wrap = vi.fn((launch: Parameters<HarnessSessionContext["wrapProcessLaunch"]>[0]) => launch);
  const place = vi.spyOn(pool, "place").mockResolvedValue({
    command: {
      credentials: { CODEX_API_KEY: "worker-key" },
      executable: "/engine",
      store: "/state",
      links: [],
      homeVariable: "TEST",
    },
    maxUntil: "2026-12-30T00:00:00.000Z",
    finish,
    wrap,
  });
  class WarmSession extends FakeHarnessSession {
    readonly engineProcess = "shared";
    async releaseForReuse() {
      return true;
    }
  }
  const session = new WarmSession();
  const stop = vi.spyOn(session, "stop");
  const reuse = vi.spyOn(session, "releaseForReuse");
  const driver = new FakeHarnessDriver("test-driver", () => session);
  const create = driver.create.bind(driver);
  driver.create = async (input) => {
    const adapter = await create(input);
    return {
      ...adapter,
      capabilities: { ...adapter.capabilities, warmReuse: true, sharedEngineProcess: true },
    };
  };
  const registry = new HarnessRegistry();
  registry.registerDriver(driver);
  const environmentId = createId("environment");
  const command = executeCommand(environmentId);
  const runtime = configuredRuntime({ environmentId, registry });
  vi.stubEnv("HTTPS_PROXY", "http://proxy.example:3128");
  vi.stubEnv("NO_PROXY", "internal.example");
  try {
    await reconcile(registry, command);
    await runtime.handleCommand(command, { send: async () => undefined });
    await waitUntil(() => runtime.activeRunIds().length === 0);
    expect(sweep).toHaveBeenCalledOnce();
    expect(place).toHaveBeenCalledOnce();
    const context = driver.context!;
    expect(context.worker).toBe((await place.mock.results[0]!.value).command);
    expect(context.sharedEngine).toBeUndefined();
    expect(context.wrapProcessLaunch).toBe(wrap);
    expect(context.environment.CODEX_API_KEY).toBe("worker-key");
    // The Run's own services, its sign-in relay among them, are reached past any proxy.
    expect(context.environment.HTTPS_PROXY).toBe("http://proxy.example:3128");
    expect(context.environment.NO_PROXY).toBe("internal.example,127.0.0.1");
    expect(place.mock.calls[0]![0].context.engineVerdicts).toBeDefined();
    expect(await place.mock.calls[0]![0].urls).toEqual([
      context.environment.OPENSTEER_BROWSER_CDP_WS,
      context.agentTools.url,
    ]);
    expect(context.machineAccessNotice).toContain("temporary worker");
    expect(context.machineAccessNotice).toContain(
      "Machine access is unavailable on a temporary worker.",
    );
    expect(context.machineAccessNotice).toContain("$PCC_PRIVATE_DIR");
    expect(context.machineAccessNotice).toContain(
      "Files and local Git commits in the shared home stay on the computer after release",
    );
    expect(context.machineAccessNotice).toContain("without a push");
    expect(context.machineAccessNotice).toContain("$PCC_PRIVATE_DIR and /tmp are lost on release");
    expect(context.machineAccessNotice).toContain(
      "Dependency installs are much slower in the shared home",
    );
    expect(context.machineAccessNotice).toContain(
      "copy the source and lockfile to a new folder under $PCC_PRIVATE_DIR, install and run there, and copy needed output back before the run ends",
    );
    expect(context.machineAccessNotice).toContain("process group stops when the run ends");
    expect(context.machineAccessNotice).toContain("containers and system services");
    expect(context.machineAccessNotice).toContain(
      "writing to the shared home until the worker is released",
    );
    expect(context.machineAccessNotice).toContain("until at most 2026-12-30T00:00:00.000Z");
    expect(context.machineAccessNotice).toContain(
      "Programs you start here yourself that use the computer’s own sign-in files directly (for example, running another agent CLI) share the person’s sign-in with the computer.",
    );
    expect(stop).toHaveBeenCalledBefore(finish);
    expect(reuse).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    vi.unstubAllEnvs();
    await runtime.close();
  }
});

it.skipIf(process.platform === "win32").each([true, false])(
  "checks an account's engine when the Runner learns of it and after an update, and ends a check when it closes (fast preparation: %s)",
  async (fast) => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-engine-checks-"));
    vi.stubEnv("PCC_PRIVATE_DIR", root);
    const executable = join(root, "test-engine");
    await writeFile(
      executable,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; fi\n' +
        'if [ "$1" = "update" ]; then echo "# updated" >> "$0"; fi\nexit 0\n',
      { mode: 0o755 },
    );
    const driverKind = HarnessIdSchema.parse("engine-checks-test");
    const pool = new WorkerPlacement(new PccClient("test"), () => 8 * 1024 ** 3);
    vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
    vi.spyOn(pool, "sweep").mockResolvedValue();
    const enabled = vi.spyOn(pool, "enabled").mockReturnValue(false);
    const examine = vi.fn<WorkerEngine["examine"]>(async () => ({ outcome: "passed" }));
    const workerEngine = vi.fn(async (_context: object): Promise<WorkerEngine> => ({
      name: "Test engine",
      executable,
      revision: 1,
      version: async () => "1.0.0",
      examine,
    }));
    const base = catalogDriver(driverKind);
    const prepare = vi.fn(async () => undefined);
    const driver: HarnessDriver = {
      ...base,
      ...(fast ? { prepare, tryPrepareFast: async () => true } : {}),
      create: async (context) => ({ ...(await base.create(context)), workerEngine }),
    };
    const registry = new HarnessRegistry();
    registry.registerDriver(
      driver,
      { status: "configured" },
      {
        create: () => driver,
        locate: () => executable,
        missing: "Engine missing",
        scope: "all",
        update: {
          executableName: "Test engine",
          minimumVersion: "1.0.0",
          native: { executableBasename: "test-engine", updateArgs: ["update"] },
          version: { args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
        },
      },
    );
    const environmentId = createId("environment");
    const info = vi.fn();
    const runtime = configuredRuntime({
      environmentId,
      registry,
      logger: { info, error: vi.fn() },
      privateStateDirectory: join(root, "private", "harness-state"),
    });
    const definitions = [harnessDefinition(driverKind, "Account", 1)];
    try {
      // Nothing can be placed from here: nothing is started either.
      await runtime.reconcileHarnesses(definitions);
      await vi.waitFor(() => expect(enabled).toHaveBeenCalled());
      expect(workerEngine).not.toHaveBeenCalled();

      enabled.mockReturnValue(true);
      // The Host syncs definitions first, then revalidates its saved catalog.
      const adapter = vi.spyOn(registry, "adapter");
      await runtime.reconcileHarnesses(definitions);
      if (fast) {
        await vi.waitFor(() => expect(adapter).toHaveBeenCalled());
        expect(workerEngine).not.toHaveBeenCalled();
        await runtime.inspectHarnesses(definitions, new AbortController().signal);
        expect(prepare).not.toHaveBeenCalled();
      }
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(
          "worker.engine-check",
          expect.objectContaining({ engine: "Test engine", outcome: "passed" }),
        ),
      );
      expect(workerEngine.mock.calls[0]![0]).toMatchObject({
        environment: expect.any(Object),
        providerState: { kind: "ambient" },
      });
      expect(examine).toHaveBeenCalledOnce();

      let signal: AbortSignal | undefined;
      examine.mockImplementation((examination) => {
        signal = examination.signal;
        const ended = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => ended.reject(new Error("aborted")));
        return ended.promise;
      });
      const invalidated = Promise.withResolvers<void>();
      await runtime.handleCommand(updateCommand(environmentId, driverKind), {
        send: async (report) => {
          if (report.type === "runner.harness-catalog-invalidated") invalidated.resolve();
        },
      });
      if (fast) {
        await invalidated.promise;
        await runtime.inspectHarnesses(definitions, new AbortController().signal);
      }
      await vi.waitFor(() => expect(examine).toHaveBeenCalledTimes(2));
      await runtime.close();
      expect(signal!.aborted).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["closed", "account offline", "unconfirmed", "shutdown", "sibling completed"])(
  "shares a real placement, drains at maxUntil and proves worker retirement (%s)",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "pcc-"));
    const socket = join(root, "api.sock");
    const records = join(root, "workers");
    let unconfirmed = scenario === "unconfirmed";
    const creates: string[] = [];
    const releases: string[] = [];
    const release = vi.spyOn(PccClient.prototype, "release");

    const server = createServer((req, res) => {
      let json = "";
      req.on("data", (chunk) => {
        json += chunk;
      });
      req.on("end", () => {
        const { id, labels } = JSON.parse(json);
        const send = (body: object) => res.end(JSON.stringify(body));
        const machine = {
          id,
          version: "v1",
          leaseUntil: new Date(Date.now() + 300_000).toISOString(),
          maxUntil: new Date(Date.now() + (creates.length === 1 ? 7_200_000 : -1)).toISOString(),
        };
        switch (req.url) {
          case "/v1/list":
            expect(labels).toEqual({ app: "opensteer-runner", runner: "my-runner" });
            // Retired reservations no longer appear in list.
            send({ workers: [] });
            break;
          case "/v1/status":
            send({
              available: true,
              ready: 2 - creates.filter((id) => !releases.includes(id)).length,
              now: new Date().toISOString(),
              expiresAt: null,
              active: creates.filter((id) => !releases.includes(id)).length,
              limit: 2,
              worker: { memoryMiB: 4096 },
              layout: { readWrite: ["/"], readOnly: ["/usr"], private: [] },
              limits: { defaultLeaseSeconds: 300, maxAgeSeconds: 7200, maxWaitSeconds: 5 },
            });
            break;
          case "/v1/create":
            expect(labels.runner).toBe("my-runner");
            creates.push(id);
            send({
              ...machine,
              maxUntil: new Date(
                Date.now() + (creates.length === 1 ? 7_200_000 : -1),
              ).toISOString(),
              state: "running",
              ssh: {
                address: "10.0.0.1",
                port: 22,
                user: "owner",
                identityFile: "/key",
                hostKey: "ssh-ed25519 AAAA",
              },
            });
            break;
          case "/v1/release":
            releases.push(id);
            if (id === creates[0] && (unconfirmed || scenario === "account offline")) {
              res.statusCode = 503;
              send({
                error: { reason: "unavailable", ...(unconfirmed ? {} : { accessClosed: true }) },
              });
            } else send({ state: "released", accessClosed: true });
            break;
          case "/v1/get":
            send({
              ...machine,
              state: "ended",
              endReason: "lease-expired",
              leaseUntil: new Date(0).toISOString(),
            });
            break;
          default:
            res.writeHead(404).end();
        }
      });
    });
    server.listen(socket);
    await once(server, "listening");
    const close = vi.fn(async () => ({ empty: true, oom: false }));
    const dropPin = vi.fn(async () => {});
    vi.spyOn(WorkerPlacement, "onComputer").mockImplementation(() => {
      const pool = new WorkerPlacement(
        new PccClient("my-runner", socket),
        () => (creates.length === 2 ? 8 * 1024 ** 3 : 0),
        async () => ({
          start: (input) => {
            input.onRemote();
            return { ready: Promise.resolve(), wrap: (launch) => launch, close };
          },
          idle: async () => true,
          memoryBytes: async () => (sessions.size >= 2 ? 1024 : 4096) * 1024 ** 2,
          close: dropPin,
        }),
        records,
      );
      pool.memory.reserveLocal(createId("run"), "other");
      return pool;
    });
    const environmentId = createId("environment");
    const [a, b, c] = [
      executeCommand(environmentId),
      executeCommand(environmentId),
      executeCommand(environmentId),
    ] as const;
    const sessions = new Map<string, HeldHarnessSession>();
    const makeRuntime = async () => {
      const registry = new HarnessRegistry();
      const driver = new FakeHarnessDriver("test-driver", (ctx) => {
        if (!ctx.worker) return new FakeHarnessSession();
        const session = new HeldHarnessSession();
        sessions.set(ctx.threadId, session);
        return session;
      });
      const create = driver.create.bind(driver);
      driver.create = async (input) => ({
        ...(await create(input)),
        workerLaunch: async () => ({
          credentials: {},
          executable: "/engine",
          homeVariable: "TEST",
          store: root,
          links: [],
        }),
      });
      registry.registerDriver(driver);
      await reconcile(registry, a, b, c);
      return configuredRuntime({ environmentId, registry });
    };
    const events: RunnerEvent[] = [];
    const sink: RunnerMessageSink = {
      send: async (message) => {
        if (message.type === "runner.event") events.push(message.event);
      },
    };
    const runtime = await makeRuntime();
    let stopped = false;
    try {
      await Promise.all([runtime.handleCommand(a, sink), runtime.handleCommand(b, sink)]);
      await waitUntil(() => sessions.size === 2);
      expect(creates).toHaveLength(1);
      await runtime.handleCommand(c, sink);
      await waitUntil(() => !runtime.activeRunIds().includes(c.context.runId));
      expect(creates).toHaveLength(2);
      // Local fallback starts the release immediately. The socket can deliver
      // it to the fake agent after the local run has already finished.
      expect(release).toHaveBeenCalledExactlyOnceWith(creates[1], expect.any(AbortSignal));
      await waitUntil(() => releases.length > 0);
      expect(releases).toEqual([creates[1]]);
      expect(sessions.has(c.context.threadId)).toBe(false);
      if (scenario === "shutdown") {
        const both = Promise.withResolvers<void>();
        close.mockImplementation(async () => {
          if (close.mock.calls.length === 2) both.resolve();
          await both.promise;
          return { empty: true, oom: false };
        });
        const proof = await runtime.close(true);
        stopped = true;
        expect(proof?.termination).toBe("proven");
      } else {
        const first = Promise.withResolvers<{ empty: boolean; oom: boolean }>();
        close.mockReturnValueOnce(first.promise);
        sessions
          .get(a.context.threadId)!
          .publish({ type: "run.completed", data: { status: "completed" } });
        await waitUntil(() => close.mock.calls.length === 1);
        if (scenario === "sibling completed") {
          sessions
            .get(b.context.threadId)!
            .publish({ type: "run.completed", data: { status: "completed" } });
          await waitUntil(() => close.mock.calls.length === 2);
        }
        first.resolve({ empty: false, oom: false });
        await waitUntil(() => runtime.activeRunIds().length === 0);
        const event = (runId: string) => events.filter((e) => e.runId === runId).at(-1);
        if (unconfirmed) {
          expect(event(a.context.runId)).toMatchObject({
            type: "run.failed",
            data: { code: runTerminationUnprovenCode },
          });
          const followup = () => ({
            ...a,
            commandId: createId("command"),
            context: { ...a.context, runId: createId("run") },
          });
          expect(await runtime.handleCommand(followup(), sink)).toMatchObject({
            status: "rejected",
            error: { reason: "previous-stop-unconfirmed" },
          });
          expect(await runtime.recheckThreadStop(a.context.threadId)).toEqual({ proven: false });
          expect(await fsPromises.readdir(records)).toEqual([
            [creates[0], a.context.runId, a.context.bindingGeneration, a.context.threadId].join(
              ".",
            ),
          ]);
          unconfirmed = false;
          await vi.waitFor(async () => expect(await fsPromises.readdir(records)).toEqual([]), {
            timeout: 8000,
          });
          await vi.waitFor(async () =>
            expect(await runtime.handleCommand(followup(), sink)).toMatchObject({
              status: "accepted",
            }),
          );
          await waitUntil(() => runtime.activeRunIds().length === 0);
        } else expect(event(a.context.runId)?.type).toBe("run.completed");
        if (scenario === "sibling completed")
          expect(event(b.context.runId)?.type).toBe("run.completed");
        else
          expect(event(b.context.runId)).toMatchObject({
            type: "run.failed",
            data: { message: expect.stringContaining("another run") },
          });
      }
      expect(close).toHaveBeenCalledTimes(2);
      expect(dropPin).toHaveBeenCalledTimes(creates.length);
      expect(releases.filter((id) => id === creates[0])).toHaveLength(
        scenario === "unconfirmed" ? 2 : 1,
      );
      expect(await fsPromises.readdir(records)).toEqual([]);
    } finally {
      if (!stopped) await runtime.close();
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(["memory kill", "local teardown exception", "computer-stopped", "released", "crashed"])(
  "always finishes the worker and reports the outcome (%s)",
  async (cause) => {
    const pool = new WorkerPlacement(new PccClient("test"));
    vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
    vi.spyOn(pool, "canPlace", "get").mockReturnValue(true);
    vi.spyOn(pool, "enabled").mockReturnValue(true);
    vi.spyOn(pool, "sweep").mockResolvedValue();
    const finish = vi.fn(async () => ({
      oom: cause === "memory kill",
      engineLost: true,
      // Memory kills and unconfirmed stops take precedence even during shutdown.
      reason:
        cause === "memory kill" || cause === "local teardown exception"
          ? "computer-stopped"
          : cause,
    }));
    vi.spyOn(pool, "place").mockResolvedValue({
      command: {
        credentials: {},
        executable: "/engine",
        store: "/state",
        links: [],
        homeVariable: "TEST",
      },
      wrap: (launch) => launch,
      maxUntil: undefined,
      finish,
    });
    const registry = new HarnessRegistry();
    registry.registerDriver(
      new FakeHarnessDriver("test-driver", () => {
        throw new Error("engine exited");
      }),
    );
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const containment = new ExecutionContainment({
      bootId: "worker-stop",
      dataDirectory: testPrivateStateRoot,
      listProcesses: async () => [],
    });
    if (cause === "local teardown exception")
      vi.spyOn(containment, "terminate").mockImplementationOnce(() => {
        throw new Error("local teardown failed");
      });
    const runtime = configuredRuntime({ environmentId, registry, containment });
    const events: RunnerEvent[] = [];
    try {
      await reconcile(registry, command);
      await runtime.handleCommand(command, {
        send: async (report) => {
          if (report.type === "runner.event") events.push(report.event);
        },
      });
      await waitUntil(() => runtime.activeRunIds().length === 0);
      expect(finish).toHaveBeenCalledExactlyOnceWith(true);
      if (cause === "computer-stopped") {
        expect(events.at(-1)).toMatchObject({
          type: "run.interrupted",
          data: { status: "interrupted", cause: "lease-lost" },
        });
        return;
      }
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "run.failed",
          data: expect.objectContaining(
            cause === "memory kill"
              ? { code: runOutOfMemoryCode, message: expect.stringContaining("worker kernel") }
              : cause === "local teardown exception"
                ? { code: runTerminationUnprovenCode }
                : { message: expect.stringContaining(`Worker ended (${cause})`) },
          ),
        }),
      );
    } finally {
      await runtime.close();
    }
  },
);

it("restores only marked conversations when PCC is unreachable and accepts unrelated work immediately", async () => {
  const root = await mkdtemp(join(tmpdir(), "pcc-offline-"));
  const client = new PccClient("my-runner", join(root, "missing.sock"));
  const status = vi.spyOn(client, "status");
  const get = vi.spyOn(client, "get");
  const release = vi.spyOn(client, "release");
  const pool = new WorkerPlacement(client, () => 0, undefined, root);
  const place = vi.spyOn(pool, "place");
  vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
  const environmentId = createId("environment");
  const [a, b, c] = [
    executeCommand(environmentId),
    executeCommand(environmentId),
    executeCommand(environmentId),
  ] as const;
  const id = randomUUID();
  for (const command of [a, b])
    await writeFile(
      join(
        root,
        [
          id,
          command.context.runId,
          command.context.bindingGeneration,
          command.context.threadId,
        ].join("."),
      ),
      "",
    );
  const registry = new HarnessRegistry();
  registry.registerDriver(new FakeHarnessDriver("test-driver", () => new FakeHarnessSession()));
  await reconcile(registry, a, b, c);
  const runtime = configuredRuntime({ environmentId, registry });
  const sink = { send: async () => undefined };
  try {
    await runtime.workerRecovery;
    expect(runtime.attachInventory()).toEqual(
      expect.arrayContaining(
        [a, b].map(({ context }) => ({
          runId: context.runId,
          threadId: context.threadId,
          environmentId,
          bindingGeneration: context.bindingGeneration,
          terminal: true,
          nextOrdinal: 0,
        })),
      ),
    );
    for (const command of [a, b]) {
      const commandId = createId("command");
      expect(
        await runtime.handleCommand(
          {
            type: "run.interrupt",
            commandId,
            environmentId,
            correlationId: CorrelationIdSchema.parse(commandId),
            runId: command.context.runId,
            threadId: command.context.threadId,
            bindingGeneration: command.context.bindingGeneration,
            stop: { id: commandId, bootId: "old-boot" },
          },
          sink,
        ),
      ).toEqual({ status: "accepted", stopState: "still-ending" });
      expect(await runtime.handleCommand(command, sink)).toMatchObject({
        status: "rejected",
        error: { reason: "previous-stop-unconfirmed" },
      });
      expect(await runtime.recheckThreadStop(command.context.threadId)).toEqual({ proven: false });
    }
    expect(await runtime.handleCommand(c, sink)).toMatchObject({ status: "accepted" });
    await waitUntil(() => runtime.activeRunIds().length === 0);
    expect(place).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(await fsPromises.readdir(root)).toHaveLength(2);
    expect((await runtime.close(true))?.termination).toBe("unknown");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["stop", "idle"])(
  "does not start a queued engine after stop or queue idle compaction (%s)",
  async (scenario) => {
    const pool = new WorkerPlacement(new PccClient("test"));
    vi.spyOn(WorkerPlacement, "onComputer").mockReturnValue(pool);
    vi.spyOn(pool, "enabled").mockReturnValue(true);
    vi.spyOn(pool, "sweep").mockResolvedValue();
    const reserve = vi.spyOn(pool.memory, "reserveLocal");
    const place = vi.spyOn(pool, "place").mockImplementation(async ({ signal }) => {
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return undefined;
    });
    const registry = new HarnessRegistry();
    const launch = vi.fn(() => new FakeHarnessSession());
    registry.registerDriver(new FakeHarnessDriver("test-driver", launch));
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    if (scenario === "idle")
      Object.assign(command.context, {
        maintenance: {
          kind: "claude-compaction",
          reason: "idle",
          sourceRunId: createId("run"),
          providerSessionId: command.context.providerSessionId,
        },
        maintenanceExpiresAt: Date.now() + 60000,
      });
    const runtime = configuredRuntime({ environmentId, registry });
    try {
      await reconcile(registry, command);
      await runtime.handleCommand(command, { send: async () => undefined });
      if (scenario === "stop") {
        await waitUntil(() => place.mock.calls.length > 0);
        expect(runtime.stopRunLocally(command.context.runId)).toBe(true);
      }
      await waitUntil(() => !runtime.activeRunIds().length);
      if (scenario === "stop") expect(launch).not.toHaveBeenCalled();
      else {
        expect(place).not.toHaveBeenCalled();
        expect(reserve).toHaveBeenCalledOnce();
      }
    } finally {
      await runtime.close();
    }
  },
);

it("remaps assistant.message.phase across live streaming IDs and gates phases on Host support", async () => {
  const driverMessageId = createId("message");
  const unstreamedId = createId("message");
  const unknownId = createId("message");
  const reported: HarnessEvent[] = [
    { type: "assistant.delta", data: { text: "Full report" } },
    {
      type: "assistant.message",
      data: {
        messageId: driverMessageId,
        content: [{ type: "text", text: "Full report" }],
      },
    },
    {
      type: "assistant.message.phase",
      data: { messageId: driverMessageId, phase: "final_answer" },
    },
    {
      type: "assistant.message.phase",
      data: { messageId: unknownId, phase: "final_answer" },
    },
    {
      type: "assistant.message",
      data: {
        messageId: unstreamedId,
        content: [{ type: "text", text: "Double checked everything." }],
        phase: "commentary",
      },
    },
  ];

  const runWithHostSupport = async (supported: boolean) => {
    const registry = new HarnessRegistry();
    registry.registerDriver(
      new FakeHarnessDriver("scripted-driver", () => new ScriptedHarnessSession(reported)),
    );
    const environmentId = createId("environment");
    const runtime = configuredRuntime({ environmentId, registry });
    const sent: RunnerOperationalReport[] = [];
    const sink: RunnerMessageSink = { send: async (message) => void sent.push(message) };
    try {
      runtime.setHostMessagePhaseEvents(supported);
      const command = executeCommand(environmentId, "scripted-driver");
      await reconcile(registry, command);
      await expect(runtime.handleCommand(command, sink)).resolves.toEqual({ status: "accepted" });
      await waitUntil(() => hasEvent(sent, "run.completed"));
      return sent.flatMap((message) => (message.type === "runner.event" ? [message.event] : []));
    } finally {
      await runtime.close();
    }
  };

  const supportedEvents = await runWithHostSupport(true);
  const supportedMessages = supportedEvents.filter((event) => event.type === "assistant.message");
  const promotions = supportedEvents.filter((event) => event.type === "assistant.message.phase");
  expect(supportedMessages).toHaveLength(2);
  // The streamed reply received a Runner-minted messageId different from driverMessageId.
  expect(supportedMessages[0]!.data.messageId).not.toBe(driverMessageId);
  expect(promotions).toHaveLength(1);
  expect(promotions[0]!.data).toEqual({
    messageId: supportedMessages[0]!.data.messageId,
    phase: "final_answer",
  });
  expect(supportedMessages[1]!.data.phase).toBe("commentary");

  const legacyEvents = await runWithHostSupport(false);
  const legacyMessages = legacyEvents.filter((event) => event.type === "assistant.message");
  expect(legacyMessages).toHaveLength(2);
  expect(legacyEvents.filter((event) => event.type === "assistant.message.phase")).toHaveLength(0);
  for (const msg of legacyMessages) expect("phase" in msg.data).toBe(false);
});
