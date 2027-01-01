import { agentHomeUnpreparedMessage } from "@opensteer/protocol/desktop";
import { runnerCapabilities } from "./host-connection.js";
import { harnessMinimumVersion } from "@opensteer/core";
import type { RunnerHarnessDriver } from "@opensteer/protocol";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { parseRunnerConfig, type RunnerConfig } from "@opensteer/config";
import {
  createId,
  HarnessIdSchema,
  ThreadAccessModeSchema,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import {
  HarnessRegistry,
  type HarnessDriver,
  type HarnessInstanceDefinition,
} from "@opensteer/harness";
import { z } from "zod";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  CorrelationIdSchema,
  HarnessInstanceCatalogSchema,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerChallengeIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  agentHomeFilesCapability,
  triggerStopGenerationCapability,
  runnerEnvironmentIds,
  runnerIntegrationsProtocolVersion,
  RunnerToHostMessageSchema,
  type RunnerCommand,
  type HarnessInstanceCatalog,
  type RunnerIntegrationsModule,
  type RunnerConnectionFence,
  type RunnerAppResult,
  type RunnerMachineFacts,
  type RunnerOperationalReport,
  type RunnerToHostMessage,
} from "@opensteer/protocol";
import WebSocket, { WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";
import {
  AgentsWorkSession,
  CausallyOrderedRunnerSink,
  WebSocketMessageSink,
  ReconnectingHostConnection,
  waitForRunnerReconnect,
} from "./host-connection.js";
import { LocalMcpServers } from "../computer-apps/local-mcp-servers.js";
import { RunnerRuntime } from "../runtime/runtime.js";
import { AgentHomeCopy } from "../folders/agent-home-copy.js";
import { AgentHomeManager } from "../folders/agent-home.js";
import type { MachineFactsSource } from "../machine-facts.js";
import {
  createHostTransport,
  providerContinuationIdentityProjector,
  RunnerConnectionFenceLedger,
} from "@opensteer/runner-client";

const serverDeploymentShape = {
  kind: "personal" as const,
} as const;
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
    "opensteer:projects": "/runner/agent-skills/skills/projects",
  },
  rootPath: "/runner/agent-skills",
} as const;
const projectContinuationIdentity = providerContinuationIdentityProjector(
  generateKeyPairSync("ed25519").privateKey,
);

async function connectedSocketPair() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let socket: WebSocket | undefined;
  try {
    await withTimeout(once(server, "listening"), 1_000, {
      timeoutError: () => new Error("Runner sink fixture never began listening"),
    });
    const connected = once(server, "connection");
    const address = server.address() as AddressInfo;
    socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const [[peer]] = await withTimeout(Promise.all([connected, once(socket, "open")]), 2_000, {
      timeoutError: () => new Error("Runner sink fixture never completed its WebSocket handshake"),
    });
    return { server, socket, peer: peer as WebSocket };
  } catch (error) {
    socket?.terminate();
    for (const client of server.clients) client.terminate();
    await withTimeout(new Promise<void>((resolve) => server.close(() => resolve())), 1_000, {
      timeoutError: () => new Error("Runner sink fixture did not close after failed setup"),
    });
    throw error;
  }
}

describe("AgentsWorkSession", () => {
  it.each(["interrupt", "revoke"] as const)(
    "%s overtakes an admitted steer but waits for execute admission",
    async (stop) => {
      const ids = {
        environmentId: createId("environment"),
        runId: createId("run"),
        threadId: createId("thread"),
      };
      const execution = Promise.withResolvers<void>();
      const steering = Promise.withResolvers<void>();
      const calls: string[] = [];
      const messages: Parameters<CausallyOrderedRunnerSink["send"]>[0][] = [];
      const sink = new CausallyOrderedRunnerSink({
        send: async (message) => void messages.push(message),
      });
      const runtime = {
        fenceRequestAnswers: vi.fn(),
        observeAgentHomeSkills: () => undefined,
        observeAgentHomeSettings: async () => undefined,
        setHostRunRetryEvents: () => undefined,
        setHostMessagePhaseEvents: () => undefined,
        setHostRunWorking: () => undefined,
        setLiveReaders: () => undefined,
        reportHeld: async () => undefined,
        setHostBackgroundWork: () => undefined,
        setHostServices: () => undefined,
        setHostRunPlacement: () => undefined,
        subscribeHarnessPreparation: () => () => undefined,
        subscribeHarnessSignIn: () => () => undefined,
        appServers: { observe: () => () => undefined },
        handleCommand: async (command: RunnerCommand) => {
          calls.push(command.type);
          if (command.type === "run.execute") await execution.promise;
          if (command.type === "run.steer") await steering.promise;
          if (command.type === "run.interrupt") {
            await sink.send(terminalEvent(ids));
            steering.resolve();
          }
          return { status: "accepted" as const };
        },
        revokeRuns: () => {
          calls.push("revoked");
          steering.resolve();
        },
      } as unknown as RunnerRuntime;
      const fail = vi.fn();
      const fence: RunnerConnectionFence = {
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        connectionGeneration: 1,
        connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
        connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
        runnerId: createId("runner"),
      };
      const work = new AgentsWorkSession({
        agents: { runtime },
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://localhost"),
          mode: "development",
        }),
        environmentId: () => ids.environmentId,
        fail,
        fence: new RunnerConnectionFenceLedger(),
        heartbeatNow: () => undefined,
        signal: new AbortController().signal,
        sink,
      });
      const execute = {
        type: "run.execute",
        context: { runId: ids.runId },
      } as RunnerCommand;
      const steer = controlCommand("run.steer", ids);
      const interrupt = controlCommand("run.interrupt", ids);
      try {
        await work.handle({ ...fence, type: "host.command", command: execute });
        await work.handle({ ...fence, type: "host.command", command: steer });
        await work.handle(
          stop === "interrupt"
            ? { ...fence, type: "host.command", command: interrupt }
            : {
                ...fence,
                type: "host.runs.revoked",
                revocations: [{ reason: "Stopped", runId: ids.runId }],
              },
        );
        expect(calls).toEqual(["run.execute"]);
        expect(runtime.fenceRequestAnswers).toHaveBeenCalledExactlyOnceWith(
          ids.runId,
          ...(stop === "interrupt" ? [interrupt] : []),
        );
        expect(work.settled()).toBe(false);
        execution.resolve();
        await vi.waitFor(() =>
          expect([...calls], `${stop} never overtook the pending steer`).toEqual([
            "run.execute",
            "run.steer",
            stop === "interrupt" ? "run.interrupt" : "revoked",
          ]),
        );
        await vi.waitFor(() => expect(work.settled(), "Command receipts never settled").toBe(true));
        expect(fail).not.toHaveBeenCalled();
        if (stop === "interrupt") {
          const receipt = messages.findIndex(
            (message) => "commandId" in message && message.commandId === interrupt.commandId,
          );
          const event = messages.findIndex((message) => message.type === "runner.event");
          expect(receipt).toBeGreaterThanOrEqual(0);
          expect(event).toBeGreaterThan(receipt);
          expect(messages.at(-1)).toMatchObject({
            type: "runner.event",
            event: { runId: ids.runId, type: "run.interrupted" },
          });
        }
      } finally {
        execution.resolve();
        steering.resolve();
        await work.close();
        sink.close();
      }
    },
  );

  it("sends sign-in and unrelated preparation changes immediately during a catalog inspection", async () => {
    const signedInId = createId("harnessInstance");
    const slowId = createId("harnessInstance");
    const fastId = createId("harnessInstance");
    const environmentId = createId("environment");
    const slowInspect = Promise.withResolvers<readonly HarnessInstanceCatalog[]>();
    let onPrepared: ((id: HarnessInstanceId) => void) | undefined;
    let onSignIn: ((id: HarnessInstanceId) => void) | undefined;
    const messages: RunnerOperationalReport[] = [];
    const sink = new CausallyOrderedRunnerSink({
      send: async (message) => {
        messages.push(message);
      },
    });
    const runtime = {
      appServers: { observe: () => () => undefined },
      attachInventory: () => [],
      initializeAgentHome: async () => undefined,
      inspectHarnesses: (harnesses: readonly HarnessInstanceDefinition[]) =>
        harnesses.some((h) => h.id === slowId) ? slowInspect.promise : Promise.resolve([]),
      observeAgentHomeSettings: () => undefined,
      observeAgentHomeSkills: () => undefined,
      reconcileHarnesses: async () => undefined,
      setHostRunRetryEvents: () => undefined,
      setHostMessagePhaseEvents: () => undefined,
      setHostRunWorking: () => undefined,
      setLiveReaders: () => undefined,
      reportHeld: async () => undefined,
      setHostBackgroundWork: () => undefined,
      setHostServices: () => undefined,
      subscribeHarnessSignIn: (listener: (id: HarnessInstanceId) => void) => {
        onSignIn = listener;
        return () => {
          onSignIn = undefined;
        };
      },
      setHostRunPlacement: () => undefined,
      subscribeHarnessPreparation: (listener: (id: HarnessInstanceId) => void) => {
        onPrepared = listener;
        return () => {
          onPrepared = undefined;
        };
      },
    } as unknown as RunnerRuntime;
    const fail = vi.fn();
    const fence: RunnerConnectionFence = {
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration: 1,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      runnerId: createId("runner"),
    };
    const work = new AgentsWorkSession({
      agents: { runtime },
      environmentId: () => environmentId,
      fail,
      fence: new RunnerConnectionFenceLedger(),
      heartbeatNow: () => undefined,
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://localhost"),
        mode: "development",
      }),
      signal: new AbortController().signal,
      sink,
    });
    try {
      const slowHarness = {
        config: {},
        driverKind: "codex",
        id: slowId,
        name: "Codex",
        runtimeRevision: 1,
        sourceId: "codex-cli",
        stateKind: "isolated",
      } as unknown as HarnessInstanceDefinition;
      await work.handle({
        ...fence,
        harnesses: [slowHarness, { ...slowHarness, id: signedInId }],
        requestId: CorrelationIdSchema.parse("slow-req"),
        type: "host.inspect-harnesses",
      });
      onPrepared?.(fastId);
      onPrepared?.(slowId);
      await vi.waitFor(() =>
        expect(messages).toContainEqual({
          harnessInstanceId: fastId,
          type: "runner.harness-catalog-invalidated",
        }),
      );
      expect(messages).not.toContainEqual({
        harnessInstanceId: slowId,
        type: "runner.harness-catalog-invalidated",
      });
      // A sign-in supersedes any preparation notification already queued
      // for this account. It must reach the Home before the older reply.
      onPrepared?.(signedInId);
      onSignIn?.(signedInId);
      const changed = { harnessInstanceId: signedInId, type: "runner.harness-catalog-invalidated" };
      await vi.waitFor(() => expect(messages).toContainEqual(changed));
      slowInspect.resolve([]);
      await vi.waitFor(() =>
        expect(messages).toContainEqual({
          harnessInstanceId: slowId,
          type: "runner.harness-catalog-invalidated",
        }),
      );
      expect(
        messages.filter(
          (report) =>
            report.type === "runner.harness-catalog-invalidated" &&
            report.harnessInstanceId === signedInId,
        ),
      ).toEqual([changed]);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      slowInspect.resolve([]);
      await work.close();
      sink.close();
      expect(onSignIn).toBeUndefined();
      expect(onPrepared).toBeUndefined();
    }
  });

  it("keeps the next connection waiting for the last writer of Agent home", async () => {
    const finish = Promise.withResolvers<void>();
    const closing = vi.spyOn(AgentHomeCopy.prototype, "close").mockReturnValue(finish.promise);
    const sink = new CausallyOrderedRunnerSink({ send: async () => undefined });
    const runtime = {
      appServers: { observe: () => () => undefined },
      observeAgentHomeSettings: () => undefined,
      observeAgentHomeSkills: () => undefined,
      setHostRunRetryEvents: () => undefined,
      setHostMessagePhaseEvents: () => undefined,
      setHostRunWorking: () => undefined,
      setLiveReaders: () => undefined,
      setHostBackgroundWork: () => undefined,
      setHostServices: () => undefined,
      setHostRunPlacement: () => undefined,
      subscribeHarnessPreparation: () => () => undefined,
      subscribeHarnessSignIn: () => () => undefined,
    } as unknown as RunnerRuntime;
    const work = new AgentsWorkSession({
      agents: {
        runtime,
        runFileOptions: { dataDirectory: tmpdir(), helperBinary: testNativeFsHelperBinary },
      },
      environmentId: () => createId("environment"),
      fail: vi.fn(),
      fence: new RunnerConnectionFenceLedger(),
      heartbeatNow: () => undefined,
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://localhost"),
        mode: "development",
      }),
      signFileTransfer: () => "",
      signal: new AbortController().signal,
      sink,
    });
    const closed = vi.fn();
    vi.useFakeTimers();
    const ended = work.close().then(closed);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(closing).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await ended;
      vi.useRealTimers();
      closing.mockRestore();
      sink.close();
    }
    expect(closed).toHaveBeenCalledOnce();
  });

  it("answers empty-inspection host.reconcile-harnesses without calling inspectHarnesses", async () => {
    const environmentId = createId("environment");
    const messages: RunnerOperationalReport[] = [];
    const sink = new CausallyOrderedRunnerSink({
      send: async (message) => {
        messages.push(message);
      },
    });
    const inspectHarnesses = vi.fn(async () => []);
    const runtime = {
      appServers: { observe: () => () => undefined },
      attachInventory: () => [],
      initializeAgentHome: async () => undefined,
      inspectHarnesses,
      observeAgentHomeSettings: () => undefined,
      observeAgentHomeSkills: () => undefined,
      reconcileHarnesses: vi.fn(async () => undefined),
      setHostRunRetryEvents: () => undefined,
      setHostMessagePhaseEvents: () => undefined,
      setHostRunWorking: () => undefined,
      setLiveReaders: () => undefined,
      reportHeld: async () => undefined,
      setHostBackgroundWork: () => undefined,
      setHostServices: () => undefined,
      setHostRunPlacement: () => undefined,
      subscribeHarnessPreparation: () => () => undefined,
      subscribeHarnessSignIn: () => () => undefined,
    } as unknown as RunnerRuntime;
    const fail = vi.fn();
    const fence: RunnerConnectionFence = {
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration: 1,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      runnerId: createId("runner"),
    };
    const work = new AgentsWorkSession({
      agents: { runtime },
      environmentId: () => environmentId,
      fail,
      fence: new RunnerConnectionFenceLedger(),
      heartbeatNow: () => undefined,
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://localhost"),
        mode: "development",
      }),
      signal: new AbortController().signal,
      sink,
    });
    try {
      await work.handle({
        ...fence,
        harnesses: [],
        inspect: [],
        requestId: CorrelationIdSchema.parse("empty-reconcile"),
        type: "host.reconcile-harnesses",
      });
      await vi.waitFor(() =>
        expect(messages).toContainEqual({
          catalogs: [],
          requestId: CorrelationIdSchema.parse("empty-reconcile"),
          type: "runner.harness-catalog",
        }),
      );
      expect(inspectHarnesses).not.toHaveBeenCalled();
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await work.close();
      sink.close();
    }
  });
});

describe("CausallyOrderedRunnerSink", () => {
  it("keeps the journal pump waiting through the command receipt and socket write", async () => {
    const ids = {
      environmentId: createId("environment"),
      runId: createId("run"),
      threadId: createId("thread"),
    };
    const decision = Promise.withResolvers<{ status: "accepted" }>();
    const writing = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    const sink = new CausallyOrderedRunnerSink({
      send: async (message) => {
        if (message.type === "runner.event") {
          writing.resolve();
          await written.promise;
        }
      },
    });
    const command = sink.applyCommand(controlCommand("run.steer", ids), () => decision.promise);
    let delivered = false;
    const delivery = sink.send(terminalEvent(ids), { waitForDelivery: true }).then(() => {
      delivered = true;
    });
    try {
      await Promise.resolve();
      expect(delivered).toBe(false);
      decision.resolve({ status: "accepted" });
      await writing.promise;
      expect(delivered).toBe(false);
      written.resolve();
      await Promise.all([command, delivery]);
      expect(delivered).toBe(true);
    } finally {
      decision.resolve({ status: "accepted" });
      written.resolve();
      await Promise.allSettled([command, delivery]);
      sink.close();
    }
  });

  it("holds events until both a pending steer and its interrupt have receipts", async () => {
    const ids = {
      environmentId: createId("environment"),
      runId: createId("run"),
      threadId: createId("thread"),
    };
    const messages: Parameters<CausallyOrderedRunnerSink["send"]>[0][] = [];
    const sink = new CausallyOrderedRunnerSink({
      send: async (message) => void messages.push(message),
    });
    const steering = Promise.withResolvers<{ status: "accepted" }>();
    const steer = sink.applyCommand(controlCommand("run.steer", ids), () => steering.promise);
    try {
      await sink.applyCommand(controlCommand("run.interrupt", ids), async () => {
        await sink.send(terminalEvent(ids));
        return { status: "accepted" };
      });
      expect(messages.map((message) => message.type)).toEqual(["runner.command-accepted"]);
      steering.resolve({ status: "accepted" });
      await steer;
      expect(messages.map((message) => message.type)).toEqual([
        "runner.command-accepted",
        "runner.command-accepted",
        "runner.event",
      ]);
    } finally {
      steering.resolve({ status: "accepted" });
      await steer;
      sink.close();
    }
  });
  it("reports an uncertain steer without converting it to a refusal", async () => {
    const messages: Parameters<CausallyOrderedRunnerSink["send"]>[0][] = [];
    const sink = new CausallyOrderedRunnerSink({
      send: async (message) => void messages.push(message),
    });
    const command = controlCommand("run.steer", {
      environmentId: createId("environment"),
      runId: createId("run"),
      threadId: createId("thread"),
    });

    await sink.applyCommand(command, async () => ({
      message: "Provider acknowledgement was lost",
      status: "uncertain",
    }));

    expect(messages).toEqual([
      {
        commandId: command.commandId,
        correlationId: command.correlationId,
        message: "Provider acknowledgement was lost",
        type: "runner.command-uncertain",
      },
    ]);
  });

  it.each(["run.interrupt", "request.resolve", "run.steer"] as const)(
    "sends the %s acceptance before a synchronous terminal event",
    async (type) => {
      const runId = createId("run");
      const threadId = createId("thread");
      const environmentId = createId("environment");
      const messages: Parameters<CausallyOrderedRunnerSink["send"]>[0][] = [];
      const sink = new CausallyOrderedRunnerSink({
        send: async (message) => void messages.push(message),
      });
      const command = controlCommand(type, { environmentId, runId, threadId });
      const terminal = terminalEvent({ environmentId, runId, threadId });

      await sink.applyCommand(command, async () => {
        await sink.send(terminal);
        expect(messages).toEqual([]);
        return { status: "accepted" };
      });

      expect(messages.map((message) => message.type)).toEqual([
        "runner.command-accepted",
        "runner.event",
      ]);
      expect(messages[1]).toEqual(terminal);
    },
  );
});

describe("WebSocketMessageSink", () => {
  it("sends app replies with only their nested fence and keeps ordinary reports fenced", async () => {
    const { server, socket, peer } = await connectedSocketPair();
    const fence: RunnerConnectionFence = {
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration: 1,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      runnerId: createId("runner"),
    };
    const ledger = new RunnerConnectionFenceLedger();
    ledger.adopt(fence, new Date(Date.now() + 60_000).toISOString());
    const sink = new WebSocketMessageSink(socket, ledger);
    const reply = {
      appId: `app_${randomUUID()}`,
      ok: false,
      error: "Test app failure",
      fence: {
        ...fence,
        bindingGeneration: 1,
        environmentId: createId("environment"),
      },

      generation: 1,
      requestId: randomUUID(),
      type: "runner.app.result",
    } satisfies RunnerAppResult;
    const receive = () =>
      withTimeout(
        new Promise<unknown>((resolve) =>
          peer.once("message", (frame) => resolve(JSON.parse(frame.toString()))),
        ),
        1_000,
        { timeoutError: () => new Error("Runner sink never delivered its fenced report") },
      );
    try {
      const storageReceived = receive();
      await sink.send(reply);
      expect(RunnerToHostMessageSchema.parse(await storageReceived)).toEqual(reply);
      const heartbeatReceived = receive();
      const heartbeat = {
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        sentAt: new Date().toISOString(),
        type: "runner.heartbeat" as const,
      };
      await sink.send(heartbeat);
      expect(RunnerToHostMessageSchema.parse(await heartbeatReceived)).toEqual({
        ...fence,
        ...heartbeat,
      });
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      sink.close();
      socket.terminate();
      peer.terminate();
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
        1_000,
        { timeoutError: () => new Error("Runner sink fixture did not close") },
      );
    }
  });

  it("turns oversized model catalogs into per-profile errors without closing the socket", async () => {
    const { server, socket, peer } = await connectedSocketPair();
    const fence: RunnerConnectionFence = {
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration: 1,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      runnerId: createId("runner"),
    };
    const ledger = new RunnerConnectionFenceLedger();
    ledger.adopt(fence, new Date(Date.now() + 60_000).toISOString());
    const sink = new WebSocketMessageSink(socket, ledger);
    const smallId = createId("harnessInstance");
    const largeId = createId("harnessInstance");
    const model = (index: number) => ({
      displayName: `Model ${index} ${"d".repeat(100)}`,
      isDefault: index === 0,
      modelId: `model-${index}-${"m".repeat(80)}`,
      nativeModelId: `native-${index}-${"n".repeat(180)}`,
      options: [],
      providerId: "test",
    });
    const readyCatalog = (harnessInstanceId: typeof smallId, models: ReturnType<typeof model>[]) =>
      HarnessInstanceCatalogSchema.parse({
        continuationIdentity: {
          continuationKey: `runner:v1:${"a".repeat(43)}`,
          driverKind: "opencode",
        },
        driverKind: "opencode",
        harnessInstanceId,
        models,
        status: "ready",
      });
    const response = {
      catalogs: [
        readyCatalog(smallId, [model(0)]),
        readyCatalog(
          largeId,
          Array.from({ length: 8_192 }, (_, index) => model(index)),
        ),
      ],
      requestId: CorrelationIdSchema.parse("large-catalog"),
      type: "runner.harness-catalog",
    } satisfies RunnerOperationalReport;
    const received = new Promise<Buffer>((resolve) =>
      peer.once("message", (frame) => resolve(Buffer.from(frame.toString()))),
    );
    try {
      await sink.send(response);
      const frame = await withTimeout(received, 1_000, {
        timeoutError: () => new Error("Runner sink never delivered the bounded profile catalog"),
      });
      expect(frame.byteLength).toBeLessThanOrEqual(1_024 * 1_024);
      const parsed = RunnerToHostMessageSchema.parse(JSON.parse(frame.toString("utf8")));
      if (parsed.type !== "runner.harness-catalog") throw new Error("Expected catalog response");
      expect(parsed.catalogs).toEqual([
        expect.objectContaining({ harnessInstanceId: smallId, status: "ready" }),
        expect.objectContaining({
          detail: expect.stringContaining("could not fit"),
          harnessInstanceId: largeId,
          models: [],
          status: "error",
        }),
      ]);
      expect(socket.readyState).toBe(WebSocket.OPEN);

      const aggregateIds = Array.from({ length: 100 }, () => createId("harnessInstance"));
      const aggregate = {
        catalogs: aggregateIds.map((id) =>
          readyCatalog(
            id,
            Array.from({ length: 30 }, (_, index) => model(index)),
          ),
        ),
        requestId: CorrelationIdSchema.parse("aggregate-catalog"),
        type: "runner.harness-catalog",
      } satisfies RunnerOperationalReport;
      expect(Buffer.byteLength(JSON.stringify({ ...fence, ...aggregate }), "utf8")).toBeGreaterThan(
        1_024 * 1_024,
      );
      const aggregateReceived = new Promise<Buffer>((resolve) =>
        peer.once("message", (aggregateFrame) => resolve(Buffer.from(aggregateFrame.toString()))),
      );
      await sink.send(aggregate);
      const aggregateFrame = await withTimeout(aggregateReceived, 1_000, {
        timeoutError: () => new Error("Runner sink never delivered the bounded aggregate catalog"),
      });
      expect(aggregateFrame.byteLength).toBeLessThanOrEqual(1_024 * 1_024);
      const aggregateParsed = RunnerToHostMessageSchema.parse(
        JSON.parse(aggregateFrame.toString("utf8")),
      );
      if (aggregateParsed.type !== "runner.harness-catalog") {
        throw new Error("Expected aggregate catalog response");
      }
      expect(aggregateParsed.catalogs).toHaveLength(100);
      expect(new Set(aggregateParsed.catalogs.map((catalog) => catalog.harnessInstanceId))).toEqual(
        new Set(aggregateIds),
      );
      expect(aggregateParsed.catalogs.some((catalog) => catalog.status === "error")).toBe(true);
      expect(aggregateParsed.catalogs.some((catalog) => catalog.status === "ready")).toBe(true);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      sink.close();
      socket.terminate();
      peer.terminate();
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
        1_000,
        { timeoutError: () => new Error("Runner sink fixture did not close") },
      );
    }
  });
});

describe("ReconnectingHostConnection reconnect timers", () => {
  it("keeps the daemon alive while waiting to reconnect", async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    let reconnectTimer: NodeJS.Timeout | undefined;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...arguments_: unknown[]) => void,
      timeout?: number,
    ) => {
      const timer = nativeSetTimeout(handler, timeout);
      reconnectTimer = timer;
      return timer;
    }) as typeof setTimeout);
    const abort = new AbortController();
    try {
      const waiting = waitForRunnerReconnect(60_000, abort.signal);
      expect(reconnectTimer?.hasRef()).toBe(true);
      abort.abort();
      await waiting;
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("keeps advertising execution and browser abilities together", async () => {
    const runtimeId = "browser-with-agents";
    const server = createServer((_request, response) => {
      response.end(JSON.stringify({ runtimeId, wireVersion: 1, state: "ready" }));
    });
    const webSockets = new WebSocketServer({ path: "/internal/v1/runners", server });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      runnerId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      version: 3 as const,
    };
    const descriptor = Promise.withResolvers<unknown>();
    const abort = new AbortController();
    webSockets.on("connection", (socket) => {
      socket.send(
        JSON.stringify({
          challengeId: `rch_${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.once("message", (raw) => {
        const message = RunnerToHostMessageSchema.safeParse(JSON.parse(raw.toString()));
        if (!message.success) {
          descriptor.reject(message.error);
          return;
        }
        if (message.data.type === "runner.enroll") descriptor.resolve(message.data.descriptor);
      });
    });
    const config = parseRunnerConfig({
      OPENSTEER_HOST_URL: `http://127.0.0.1:${address.port}`,
      OPENSTEER_RUNNER_MODULES: "agents,browser",
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "e".repeat(32),
      OPENSTEER_BROWSER_BRIDGE_URL: `http://127.0.0.1:${address.port}`,
      OPENSTEER_BROWSER_BRIDGE_TOKEN: "b".repeat(32),
      OPENSTEER_BROWSER_RUNTIME_ID: runtimeId,
      OPENSTEER_BROWSER_SIGN_IN: "1",
    });
    const hostTransport = createHostTransport({
      hostOrigin: config.hostUrl,
      mode: "development",
    });
    const runtime = new RunnerRuntime({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      hostTransport,
      bootId,
      deploymentShape: serverDeploymentShape,
      environmentId,
      harnesses: new HarnessRegistry(),
      dataDirectory: "/tmp/opensteer-browser-agents-test",
      privateStateDirectory: "/tmp/opensteer-browser-agents-test/state",
      browserHarnessExecutable: "/opt/opensteer/browser-harness",
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }) => path,
        prepare: async () => {
          throw new Error("not used");
        },
      },
    });
    const connection = new ReconnectingHostConnection({
      bootId,
      config,
      identity,
      identityStore: { acceptHostConnection: async () => identity },
      logger: { info: () => {}, error: () => {} },
      runtimeVersion: "test",
      agents: {
        runtime,
      },
      browserBridge: config.browserBridge,
    });
    const running = connection.run(abort.signal);
    try {
      await expect(
        withTimeout(descriptor.promise, 2_000, {
          timeoutError: () => new Error("The combined Runner never advertised its modules"),
        }),
      ).resolves.toMatchObject({
        modules: {
          agents: { environmentIds: [environmentId] },
          browser: {
            runtimeId,
            wireVersion: 1,
            cdpBoundary: 1,
            sharedControl: 1,
            signIn: { version: 3 },
            cardFill: 1,
          },
        },
      });
    } finally {
      abort.abort();
      connection.close();
      await running;
      await runtime.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolve) => webSockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps processing control messages while a catalog lifecycle operation is pending", async () => {
    const server = createServer();
    const webSockets = new WebSocketServer({
      maxPayload: 1024 * 1024,
      path: "/internal/v1/runners",
      perMessageDeflate: false,
      server,
    });
    await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    const address = server.address() as AddressInfo;
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const harness = {
      config: {} as unknown as RunnerConfig,
      driverKind: "native",
      id: createId("harnessInstance"),
      name: "Native",
      runtimeRevision: 1,
      sourceId: "test",
      stateKind: "isolated",
    } as const;
    const otherHarness = { ...harness, id: createId("harnessInstance"), name: "Other" } as const;
    const abort = new AbortController();
    let finishInspection!: () => void;
    const inspection = new Promise<readonly []>((resolve) => {
      finishInspection = () => resolve([]);
    });
    let catalogCanceled = false;
    let authorization: string | undefined;
    let completedCatalogs = 0;
    let fence!: RunnerConnectionFence;
    const received: unknown[] = [];
    webSockets.on("connection", (socket, request) => {
      authorization = request.headers.authorization;
      const challenge = {
        challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
        hostSessionId: "host-session-with-at-least-thirty-two-characters",
        nonce: "runner-challenge-with-at-least-thirty-two-characters",
        proofFormatVersion: 2,
        runEventsVersion: 2,
        type: "host.challenge" as const,
      };
      socket.send(JSON.stringify(challenge));
      socket.on("message", (frame) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(frame.toString("utf8")));
        received.push(message);
        if (message.type === "runner.enroll") {
          // Every post-authentication frame carries the same fence in both
          // directions, so the fake Host mints one and repeats it.
          fence = {
            bootId: message.descriptor.bootId,
            connectionGeneration: 1,
            connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
            connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
            runnerId: message.descriptor.runnerId,
          };
          socket.send(
            JSON.stringify({
              ...fence,
              allowedModules: ["agents"],
              connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
              environmentIds: runnerEnvironmentIds(message.descriptor),
              heartbeatIntervalMs: 1_000,
              serverTime: new Date().toISOString(),
              type: "host.welcome",
            }),
          );
          socket.send(
            JSON.stringify({
              ...fence,
              harnesses: [harness],
              requestId: CorrelationIdSchema.parse("cold-catalog"),
              type: "host.reconcile-harnesses",
            }),
          );
          socket.send(
            JSON.stringify({
              ...fence,
              harnesses: [harness],
              requestId: CorrelationIdSchema.parse("joined-cold-catalog"),
              type: "host.reconcile-harnesses",
            }),
          );
          socket.send(
            JSON.stringify({
              ...fence,
              harnesses: [otherHarness],
              requestId: CorrelationIdSchema.parse("overtaking-catalog"),
              type: "host.inspect-harnesses",
            }),
          );
          socket.send(
            JSON.stringify({
              ...fence,
              command: {
                commandId: createId("command"),
                correlationId: CorrelationIdSchema.parse("connection-test"),
                environmentId: createId("environment"),
                runId: createId("run"),
                threadId: createId("thread"),
                type: "run.interrupt",
              },
              type: "host.command",
            }),
          );
        } else if (message.type === "runner.command-rejected") {
          finishInspection();
        } else if (message.type === "runner.harness-catalog") {
          if (message.requestId === "overtaking-catalog") return;
          completedCatalogs += 1;
          if (completedCatalogs < 2) return;
          socket.send(
            JSON.stringify({
              ...fence,
              harnesses: [harness],
              requestId: CorrelationIdSchema.parse("disconnected-catalog"),
              type: "host.inspect-harnesses",
            }),
          );
          setTimeout(() => {
            socket.close();
            setTimeout(() => abort.abort(new Error("test complete")), 20);
          }, 20);
        }
      });
    });

    const registry = new HarnessRegistry();
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const runtime = new RunnerRuntime({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      hostTransport: createHostTransport({
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        mode: "development",
      }),
      bootId,
      deploymentShape: serverDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname("/tmp/opensteer-runner-connection-test/state"),
      privateStateDirectory: "/tmp/opensteer-runner-connection-test/state",
      browserHarnessExecutable: "/opt/opensteer/browser-harness",
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }) => path,
        prepare: async () => Promise.reject(new Error("not used")),
      },
    });
    // A reconcile no longer holds the connection, so calls arrive in the order
    // work becomes ready rather than the order messages were sent; each
    // answer is chosen by what it inspects.
    let nativeInspections = 0;
    vi.spyOn(runtime, "inspectHarnesses").mockImplementation((definitions, signal) => {
      if (definitions[0]?.id === otherHarness.id) return Promise.resolve([]);
      nativeInspections += 1;
      if (nativeInspections === 1) return inspection;
      return new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            catalogCanceled = true;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    });
    const config: RunnerConfig = {
      browserBridge: undefined,
      dataDirectory: "/tmp/opensteer-runner-connection-test",
      deploymentShape: serverDeploymentShape,
      enrollmentToken: "x".repeat(32),
      environmentId,
      hostUrl: new URL(`http://127.0.0.1:${address.port}`),
      maxConcurrentTriggerPrograms: 4,
      mode: "development",
      modules: ["agents", "browser", "shell"],
      name: "Test runner",
      nodeExecutable: process.execPath,
      runnerId,
      runnerKind: "main",
    } as unknown as RunnerConfig;
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const connection = new ReconnectingHostConnection({
      agents: {
        runtime,
      },
      bootId,
      config,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      logger: { error: () => undefined, info: () => undefined },
      runtimeVersion: "test",
    });

    try {
      await connection.run(abort.signal);
      expect(authorization).toBeUndefined();
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "runner.harness-catalog",
          requestId: "cold-catalog",
          catalogs: [],
        }),
      );
      const commandIndex = received.findIndex(
        (message) => (message as { type: string }).type === "runner.command-rejected",
      );
      const catalogIndex = received.findIndex((message) => {
        const parsed = RunnerToHostMessageSchema.parse(message);
        return parsed.type === "runner.harness-catalog" && parsed.requestId === "cold-catalog";
      });
      expect(commandIndex).toBeGreaterThanOrEqual(0);
      expect(catalogIndex).toBeGreaterThan(commandIndex);

      expect(received[0]).toMatchObject({
        descriptor: {
          // An agent-executing computer carries its work location, harnesses
          // and storage inside the agents module rather than at the top level.
          modules: {
            agents: {
              environmentIds: [environmentId],
              computerTool: 1,

              harnessDrivers: [],
            },
          },
          runnerId,
        },
        proofFormatVersion: 2,
        type: "runner.enroll",
      });
      // Readiness is reported once the modules answered, separately from the
      // welcome that only established the connection.
      expect(received[1]).toMatchObject({
        modules: [expect.objectContaining({ module: "agents", readiness: "ready" })],
        type: "runner.modules.report",
      });
      expect(received).toContainEqual(
        expect.objectContaining({
          error: { code: "forbidden", message: expect.any(String), retryable: false },
          type: "runner.command-rejected",
        }),
      );
      const catalogRequestIds = received.flatMap((message) =>
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === "runner.harness-catalog" &&
        "requestId" in message
          ? [message.requestId]
          : [],
      );
      expect(catalogRequestIds).toEqual([
        "overtaking-catalog",
        "cold-catalog",
        "joined-cold-catalog",
      ]);
      expect(catalogCanceled).toBe(true);
      expect(runtime.inspectHarnesses).toHaveBeenCalledTimes(3);
    } finally {
      connection.close();
      await runtime.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it("serves shell alone on a computer that runs no agents", async () => {
    // A reach-only computer advertises one module, opens its stream, and has
    // nothing to run: a Run command that reaches it anyway is refused with a
    // sentence rather than by dropping the connection its sessions ride on.
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const abort = new AbortController();
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ perMessageDeflate: false, server });
    const received: RunnerToHostMessage[] = [];
    let descriptorModules: unknown;
    let descriptorCapabilities: readonly string[] = [];
    let fence: RunnerConnectionFence | undefined;
    webSockets.on("connection", (socket, request) => {
      if (request.url !== "/internal/v1/runners") {
        // The module stream attaches its reader after the socket opens, so a
        // frame written in the same breath as the handshake can be missed.
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
              expiresAt: new Date(Date.now() + 30_000).toISOString(),
              hostSessionId: "h".repeat(32),
              module: "shell",
              nonce: "n".repeat(32),
              type: "host.auxiliary.challenge",
            }),
          );
        }, 5);
        socket.once("message", () => {
          setTimeout(() => {
            socket.send(
              JSON.stringify({
                ...fence,
                auxiliaryStreamId: RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`),
                heartbeatIntervalMs: 60_000,
                module: "shell",
                serverTime: new Date().toISOString(),
                streamLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
                type: "host.auxiliary.welcome",
              }),
            );
          }, 5);
        });
        return;
      }
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.on("message", (raw) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString("utf8")));
        received.push(message);
        if (message.type === "runner.enroll") {
          descriptorModules = message.descriptor.modules;
          descriptorCapabilities = message.descriptor.capabilities;
          fence = {
            bootId: message.descriptor.bootId,
            connectionGeneration: 1,
            connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
            connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
            runnerId: message.descriptor.runnerId,
          };
          socket.send(
            JSON.stringify({
              ...fence,
              allowedModules: ["shell"],
              connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
              environmentIds: runnerEnvironmentIds(message.descriptor),
              heartbeatIntervalMs: 60_000,
              serverTime: new Date().toISOString(),
              type: "host.welcome",
            }),
          );
          return;
        }
        if (message.type === "runner.auxiliary.ticket-request") {
          socket.send(
            JSON.stringify({
              ...fence,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              module: message.module,
              requestId: message.requestId,
              ticket: "ticket.for.shell",
              type: "host.auxiliary.ticket",
            }),
          );
          return;
        }
        if (message.type === "runner.modules.report") {
          socket.send(
            JSON.stringify({
              ...fence,
              command: {
                commandId: createId("command"),
                correlationId: CorrelationIdSchema.parse("reach-only-command"),
                environmentId: createId("environment"),
                runId: createId("run"),
                threadId: createId("thread"),
                type: "run.interrupt",
              },
              type: "host.command",
            }),
          );
          return;
        }
        if (message.type === "runner.command-rejected") {
          abort.abort(new Error("test complete"));
        }
      });
    });

    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const connection = new ReconnectingHostConnection({
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-reach-only-test",
        deploymentShape: { kind: "personal" },
        enrollmentToken: "r".repeat(32),
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["shell"],

        name: "Reachable Mac",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "local",
      } as unknown as RunnerConfig,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      logger: { error: () => undefined, info: () => undefined },
      runtimeVersion: "test",
      shellModule: {
        descriptor: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
        helperBinary: process.execPath,
        hostKeyPath: "/runner/shell_host_ed25519",
      },
    });

    try {
      await connection.run(abort.signal);
      expect(descriptorCapabilities).toEqual(expect.arrayContaining(["background-text-v1"]));
      expect(descriptorModules).toEqual({
        shell: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
      });
      // Readiness names the running module and only that one.
      expect(
        received.flatMap((message) =>
          message.type === "runner.modules.report" ? [message.modules] : [],
        ),
      ).toEqual([[expect.objectContaining({ module: "shell", readiness: "ready" })]]);
      expect(received).toContainEqual(
        expect.objectContaining({
          error: {
            code: "forbidden",
            message: "This computer does not run agents.",
            retryable: false,
          },
          type: "runner.command-rejected",
        }),
      );
    } finally {
      connection.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it("says hello again when its integrations descriptor changes after the hello", async () => {
    // A Windows or Linux driver that answered only after the Runner's boot probe gave up was
    // advertised without its window video; its first description restates the module.
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const abort = new AbortController();
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ perMessageDeflate: false, server });
    const advertised: unknown[] = [];
    webSockets.on("connection", (socket, request) => {
      if (request.url !== "/internal/v1/runners") {
        socket.close();
        return;
      }
      const generation = advertised.length + 1;
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.on("message", (raw) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString("utf8")));
        if (message.type !== "runner.enroll" && message.type !== "runner.authenticate") return;
        advertised.push(message.descriptor.modules.integrations);
        socket.send(
          JSON.stringify({
            bootId: message.descriptor.bootId,
            connectionGeneration: generation,
            connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
            connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
            runnerId: message.descriptor.runnerId,
            allowedModules: ["integrations"],
            connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            environmentIds: runnerEnvironmentIds(message.descriptor),
            heartbeatIntervalMs: 60_000,
            serverTime: new Date().toISOString(),
            type: "host.welcome",
          }),
        );
      });
    });
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const initial = {
      platform: "linux",
      protocolVersion: runnerIntegrationsProtocolVersion,
      computerUseVersion: 2,
    } as const;
    let current: RunnerIntegrationsModule = initial;
    const listeners = new Set<() => void>();
    const info = vi.fn();
    let connected = 0;
    const connection = new ReconnectingHostConnection({
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-integrations-descriptor-test",
        deploymentShape: { kind: "personal" },
        enrollmentToken: "i".repeat(32),
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["integrations"],
        name: "Linux desktop",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "local",
      } as unknown as RunnerConfig,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      integrationsModule: {
        descriptor: initial,
        currentDescriptor: () => current,
        onDescriptorChanged: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        localMcp: new LocalMcpServers(),
        providers: [],
      },
      logger: { error: () => undefined, info },
      onConnected: () => {
        connected += 1;
      },
      platform: "linux",
      runtimeVersion: "test",
    });
    const running = connection.run(abort.signal);
    try {
      const restated = "This computer's integrations changed; reconnecting to tell the Host";
      await vi.waitFor(() => expect(connected).toBe(1));
      expect(advertised).toEqual([initial]);
      // Nothing new: the connection is kept. The check is synchronous, so it would have
      // decided to reconnect by now.
      for (const listener of listeners) listener();
      expect(info).not.toHaveBeenCalledWith(restated);

      current = { ...initial, macWindowVideoVersion: 1, displayProfile: 1 };
      for (const listener of listeners) listener();
      expect(info).toHaveBeenCalledWith(restated);
      await vi.waitFor(() => expect(connected).toBe(2));
      expect(advertised).toEqual([initial, current]);
    } finally {
      abort.abort(new Error("test complete"));
      await running.catch(() => undefined);
      connection.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it("reopens a module stream whose lease expires without dropping the connection", async () => {
    // A helper runtime that cannot renew its stream lease is a helper runtime
    // that went away for a while. The stream it held ends, but the primary
    // connection that authorized it is untouched, so the Runner asks that same
    // connection for another ticket and comes back on a fresh stream. Nothing
    // reconnects, and nothing crashes on the heartbeat timer.
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const abort = new AbortController();
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ perMessageDeflate: false, server });
    const heartbeats: RunnerToHostMessage[] = [];
    const auxiliaryStreamIds: string[] = [];
    const readyModules: string[] = [];
    let primaryConnections = 0;
    let primaryClosed = false;
    let reopenedWithPrimaryUp = false;
    let fence: RunnerConnectionFence | undefined;
    webSockets.on("connection", (socket, request) => {
      if (request.url !== "/internal/v1/runners") {
        const attempt = auxiliaryStreamIds.length + 1;
        const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
        auxiliaryStreamIds.push(auxiliaryStreamId);
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
              expiresAt: new Date(Date.now() + 30_000).toISOString(),
              hostSessionId: "h".repeat(32),
              module: "shell",
              nonce: "n".repeat(32),
              type: "host.auxiliary.challenge",
            }),
          );
        }, 5);
        socket.once("message", () => {
          setTimeout(() => {
            socket.send(
              JSON.stringify({
                ...fence,
                auxiliaryStreamId,
                heartbeatIntervalMs: 60_000,
                module: "shell",
                serverTime: new Date().toISOString(),
                // The first stream is never renewed, so its lease runs out
                // under a Runner that is otherwise perfectly healthy. The
                // replacement is a normal, healthy stream.
                streamLeaseExpiresAt: new Date(
                  Date.now() + (attempt === 1 ? 200 : 120_000),
                ).toISOString(),
                type: "host.auxiliary.welcome",
              }),
            );
          }, 5);
        });
        return;
      }
      primaryConnections += 1;
      socket.on("close", () => {
        primaryClosed = true;
      });
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.on("message", (raw) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString("utf8")));
        if (message.type === "runner.enroll") {
          fence = {
            bootId: message.descriptor.bootId,
            connectionGeneration: 1,
            connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
            connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
            runnerId: message.descriptor.runnerId,
          };
          socket.send(
            JSON.stringify({
              ...fence,
              allowedModules: ["shell"],
              connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
              environmentIds: runnerEnvironmentIds(message.descriptor),
              heartbeatIntervalMs: 1_000,
              serverTime: new Date().toISOString(),
              type: "host.welcome",
            }),
          );
          return;
        }
        // Every reopen asks this same primary connection for its own ticket.
        if (message.type === "runner.auxiliary.ticket-request") {
          socket.send(
            JSON.stringify({
              ...fence,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              module: message.module,
              requestId: message.requestId,
              ticket: "ticket.for.shell",
              type: "host.auxiliary.ticket",
            }),
          );
          return;
        }
        if (message.type === "runner.modules.report") {
          for (const report of message.modules) readyModules.push(report.module);
          if (readyModules.filter((module) => module === "shell").length >= 2 && !primaryClosed) {
            reopenedWithPrimaryUp = true;
          }
          return;
        }
        if (message.type === "runner.heartbeat") {
          heartbeats.push(message);
          // Stop on the first heartbeat after the module came back: the timer
          // is still running and the connection never went anywhere.
          if (readyModules.filter((module) => module === "shell").length >= 2) {
            abort.abort(new Error("test complete"));
          }
        }
      });
    });

    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const loggedErrors: {
      message: string;
      details: Readonly<Record<string, unknown>> | undefined;
    }[] = [];
    const connection = new ReconnectingHostConnection({
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-lease-expiry-test",
        deploymentShape: { kind: "personal" },
        enrollmentToken: "r".repeat(32),
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["shell"],

        name: "Reachable Mac",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "local",
      } as unknown as RunnerConfig,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      logger: {
        error: (message, details) => void loggedErrors.push({ details, message }),
        info: () => undefined,
      },
      runtimeVersion: "test",
      shellModule: {
        descriptor: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
        helperBinary: process.execPath,
        hostKeyPath: "/runner/shell_host_ed25519",
      },
    });

    // The bug this guards was an exception thrown from a getter on the
    // heartbeat timer, which no caller could catch and which ended the
    // process. Capturing it here keeps the assertion about the Runner rather
    // than about how the test runner reports a crash.
    const uncaught: unknown[] = [];
    const captureUncaught = (error: unknown) => void uncaught.push(error);
    process.on("uncaughtException", captureUncaught);
    try {
      await connection.run(abort.signal);

      expect(uncaught).toEqual([]);
      // The module came back on a stream of its own, and said so again.
      expect(auxiliaryStreamIds).toHaveLength(2);
      expect(auxiliaryStreamIds[0]).not.toBe(auxiliaryStreamIds[1]);
      expect(readyModules.filter((module) => module === "shell")).toHaveLength(2);
      // ...without the connection underneath it going anywhere: it was still
      // open when the module came back, and it was never opened a second time.
      expect(reopenedWithPrimaryUp).toBe(true);
      expect(primaryConnections).toBe(1);
      expect(heartbeats.length).toBeGreaterThanOrEqual(1);
      expect(loggedErrors.map((entry) => entry.message)).not.toContain("Runner connection closed");
    } finally {
      process.off("uncaughtException", captureUncaught);
      connection.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  }, 20_000);

  it.each([
    {
      closeCodes: [4010],
      connections: 1,
      name: "stops the moment its identity is revoked",
      refusalFrame: false,
    },
    {
      closeCodes: [4003, 1001, 4010],
      connections: 3,
      name: "keeps reconnecting through every other refusal",
      refusalFrame: false,
    },
    {
      closeCodes: [4010],
      connections: 1,
      name: "stops when a refusal frame arrives before the revoked close",
      refusalFrame: true,
    },
    {
      closeCodes: [4003, 4010],
      connections: 2,
      name: "reconnects when a refusal frame arrives before any other close",
      refusalFrame: true,
    },
  ])("$name", async ({ closeCodes, connections, refusalFrame }) => {
    // 4003 carries lease expiry and ordinary authentication refusals — the
    // Personal "remote access is off" answer among them — so only the dedicated
    // revoked code may end a Runner that would otherwise keep trying.
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ path: "/internal/v1/runners", server });
    let attempts = 0;
    webSockets.on("connection", (socket) => {
      const code = closeCodes[attempts] ?? 1001;
      attempts += 1;
      const reason = code === 4010 ? "Runner identity was revoked" : "Runner refused";
      if (!refusalFrame) {
        socket.close(code, reason);
        return;
      }
      // The Host's other ordering: it answers the proof with an error frame and
      // closes immediately after, so the frame is read before the code lands.
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.once("message", () => {
        socket.send(
          JSON.stringify({
            error: { code: "forbidden", message: "Runner authentication failed", retryable: false },
            type: "host.error",
          }),
        );
        socket.close(code, reason);
      });
    });

    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    let revocations = 0;
    const connection = new ReconnectingHostConnection({
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-revoked-test",
        deploymentShape: { kind: "personal" },
        enrollmentToken: "v".repeat(32),
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["shell"],

        name: "Reachable Mac",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "local",
      } as unknown as RunnerConfig,
      identity,
      identityStore: { acceptHostConnection: async () => identity },
      logger: { error: () => undefined, info: () => undefined },
      onRevoked: () => {
        revocations += 1;
      },
      runtimeVersion: "test",
      shellModule: {
        descriptor: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
        helperBinary: process.execPath,
        hostKeyPath: "/runner/shell_host_ed25519",
      },
    });

    try {
      // The loop ends by itself: nothing aborts this signal.
      await connection.run(new AbortController().signal);
      expect(attempts).toBe(connections);
      expect(revocations).toBe(1);
    } finally {
      connection.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it("says when it waits for its owner to sign in on it again, and keeps trying", async () => {
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ path: "/internal/v1/runners", server });
    let attempts = 0;
    webSockets.on("connection", (socket) => {
      attempts += 1;
      // A restore refuses it until a session is bound with its key; then it is removed, which
      // ends this test's loop.
      if (attempts > 1) {
        socket.close(4010, "Runner identity was revoked");
        return;
      }
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.once("message", () => {
        socket.send(
          JSON.stringify({
            error: {
              code: "forbidden",
              message: "Opensteer was restored from a backup.",
              reason: "runner-sign-in-required",
              retryable: false,
            },
            type: "host.error",
          }),
        );
        socket.close(4003, "Runner refused");
      });
    });
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 3,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    let signInRequired = 0;
    const connection = new ReconnectingHostConnection({
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-sign-in-required-test",
        deploymentShape: { kind: "personal" },
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["shell"],
        name: "Restored Mac",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "local",
      } as unknown as RunnerConfig,
      identity,
      identityStore: { acceptHostConnection: async () => identity },
      logger: { error: () => undefined, info: () => undefined },
      onSignInRequired: () => {
        signInRequired += 1;
      },
      runtimeVersion: "test",
      shellModule: {
        descriptor: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
        helperBinary: process.execPath,
        hostKeyPath: "/runner/shell_host_ed25519",
      },
    });
    try {
      await connection.run(new AbortController().signal);
      expect(signInRequired).toBe(1);
      expect(attempts).toBe(2);
    } finally {
      connection.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it.each([
    { name: "three plain refusals in a row", reasons: [undefined, undefined, undefined], told: 1 },
    { name: "two of them", reasons: [undefined, undefined], told: 0 },
    {
      name: "three with another answer between them",
      reasons: [undefined, undefined, "runner-sign-in-required", undefined],
      told: 0,
    },
  ])("says it isn't recognized after $name: $told", async ({ reasons, told }) => {
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ server, path: "/internal/v1/runners" });
    let attempts = 0;
    webSockets.on("connection", (socket) => {
      const attempt = attempts++;
      if (attempt >= reasons.length) {
        socket.close(4010, "Runner identity was revoked");
        return;
      }
      const reason = reasons[attempt];
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.once("message", () => {
        socket.send(
          JSON.stringify({
            error: {
              code: "forbidden",
              message: "Runner authentication failed",
              ...(reason ? { reason } : {}),
              retryable: false,
            },
            type: "host.error",
          }),
        );
        socket.close(4003, "Runner refused");
      });
    });
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 3,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const onNotRecognized = vi.fn();
    const connection = new ReconnectingHostConnection({
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-not-recognized-test",
        deploymentShape: { kind: "personal" },
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["shell"],
        name: "Mac added after the copy",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "local",
      } as unknown as RunnerConfig,
      identity,
      identityStore: { acceptHostConnection: async () => identity },
      logger: { error: () => undefined, info: () => undefined },
      onNotRecognized,
      runtimeVersion: "test",
      shellModule: {
        descriptor: {
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
          platform: "darwin",
        },
        helperBinary: process.execPath,
        hostKeyPath: "/runner/shell_host_ed25519",
      },
    });
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      await connection.run(new AbortController().signal);
      expect(attempts).toBe(reasons.length + 1);
      expect(onNotRecognized).toHaveBeenCalledTimes(told);
    } finally {
      random.mockRestore();
      connection.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });

  it("reports settings.json in the Agent home its welcome names before it attaches", async () => {
    const agentHome = await realpath(await mkdtemp(join(tmpdir(), "opensteer-settings-attach-")));
    const settings = { backgroundModels: { naming: [{ engine: "codex" }] } };
    await writeFile(join(agentHome, "settings.json"), JSON.stringify(settings));
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const abort = new AbortController();
    const received: RunnerToHostMessage[] = [];
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ server, path: "/internal/v1/runners" });
    webSockets.on("connection", (socket) => {
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.on("message", (raw) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString()));
        received.push(message);
        if (message.type === "runner.executions.attach") abort.abort(new Error("test complete"));
        if (message.type !== "runner.enroll") return;
        socket.send(
          JSON.stringify({
            agentHome: { computerId: runnerId, path: agentHome },
            allowedModules: ["agents"],
            bootId: message.descriptor.bootId,
            connectionGeneration: 1,
            connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
            connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
            environmentIds: runnerEnvironmentIds(message.descriptor),
            heartbeatIntervalMs: 60_000,
            runnerId: message.descriptor.runnerId,
            serverTime: new Date().toISOString(),
            type: "host.welcome",
          }),
        );
      });
    });
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const runtime = new RunnerRuntime({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      hostTransport: createHostTransport({
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        mode: "development",
      }),
      bootId,
      deploymentShape: serverDeploymentShape,
      environmentId,
      harnesses: new HarnessRegistry(),
      dataDirectory: join(agentHome, ".runner"),
      privateStateDirectory: join(agentHome, ".runner", "state"),
      browserHarnessExecutable: "/opt/opensteer/browser-harness",
      projectContinuationIdentity,
      agentHome: new AgentHomeManager(runnerId, join(agentHome, ".runner")),
    });
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const connection = new ReconnectingHostConnection({
      agents: { runtime },
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: join(agentHome, ".runner"),
        deploymentShape: serverDeploymentShape,
        enrollmentToken: "s".repeat(32),
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["agents"],
        name: "Hosting computer",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "main",
      } as unknown as RunnerConfig,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      logger: { error: () => undefined, info: () => undefined },
      runtimeVersion: "test",
    });
    try {
      await connection.run(abort.signal);
      const enroll = received.find((message) => message.type === "runner.enroll");
      expect(enroll?.descriptor.capabilities).toContain("agent-home-settings-v1");
      const reported = received.filter(
        (message) =>
          message.type === "runner.settings.report" || message.type === "runner.executions.attach",
      );
      expect(reported.map((message) => message.type)).toEqual([
        "runner.settings.report",
        "runner.executions.attach",
      ]);
      expect(reported[0]).toMatchObject({ environmentId, result: { status: "valid", settings } });
    } finally {
      connection.close();
      await runtime.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await rm(agentHome, { recursive: true, force: true });
    }
  });

  it("re-enrolls when the Host no longer knows this Runner's persisted key", async () => {
    // Resetting the Host database leaves a previously connected Runner holding
    // an identity file the Host has never seen. Retrying that key can never
    // succeed, so a Runner that also holds a fresh enrollment credential must
    // fall back to enrolling rather than looping on a rejected signature.
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const abort = new AbortController();
    const proofTypes: string[] = [];
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address() as AddressInfo;
    const webSockets = new WebSocketServer({ server, path: "/internal/v1/runners" });
    webSockets.on("connection", (socket) => {
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.on("message", (raw) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString()));
        if (message.type !== "runner.enroll" && message.type !== "runner.authenticate") return;
        proofTypes.push(message.type);
        if (message.type === "runner.authenticate") {
          socket.send(
            JSON.stringify({
              error: {
                code: "forbidden",
                message: "Runner authentication failed",
                retryable: false,
              },
              type: "host.error",
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            allowedModules: ["agents"],
            bootId: message.descriptor.bootId,
            connectionGeneration: 1,
            connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
            connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
            environmentIds: runnerEnvironmentIds(message.descriptor),
            heartbeatIntervalMs: 1_000,
            runnerId: message.descriptor.runnerId,
            serverTime: new Date().toISOString(),
            type: "host.welcome",
          }),
        );
        abort.abort(new Error("test complete"));
      });
    });

    const registry = new HarnessRegistry();
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const runtime = new RunnerRuntime({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      hostTransport: createHostTransport({
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        mode: "development",
      }),
      bootId,
      deploymentShape: serverDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: dirname("/tmp/opensteer-runner-reenroll-test/state"),
      privateStateDirectory: "/tmp/opensteer-runner-reenroll-test/state",
      browserHarnessExecutable: "/opt/opensteer/browser-harness",
      projectContinuationIdentity,
      agentHome: {
        folder: async ({ path }) => path,
        prepare: async () => Promise.reject(new Error("not used")),
      },
    });
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      // Previously connected, so the Runner would otherwise only ever sign.
      lastConnectionGeneration: 7,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const connection = new ReconnectingHostConnection({
      agents: {
        runtime,
      },
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-runner-reenroll-test",
        deploymentShape: serverDeploymentShape,
        enrollmentToken: "y".repeat(32),
        environmentId,
        hostUrl: new URL(`http://127.0.0.1:${address.port}`),
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["agents", "browser", "shell"],
        name: "Test runner",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "main",
      } as unknown as RunnerConfig,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      logger: { error: () => undefined, info: () => undefined },
      runtimeVersion: "test",
    });

    try {
      await connection.run(abort.signal);
      expect(proofTypes).toEqual(["runner.authenticate", "runner.enroll"]);
    } finally {
      connection.close();
      await runtime.close();
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolvePromise) => webSockets.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  });
});

describe("ReconnectingHostConnection engine rechecks", () => {
  const driverKind = HarnessIdSchema.parse("engine-recheck-test");

  it.each([false, true])(
    "reconciles the complete set but answers only requested accounts (failure: %s)",
    async (failure) => {
      const host = await fakeAgentsHost();
      const runner = engineRecheckRunner(host.url, () => false);
      const first = {
        config: {} as unknown as RunnerConfig,
        driverKind,
        id: createId("harnessInstance"),
        name: "First",
        runtimeRevision: 1,
        sourceId: "test",
        stateKind: "ambient" as const,
      };
      const second = { ...first, id: createId("harnessInstance"), name: "Second" };
      const harnesses = [first, second];
      const catalogFor = (harness: typeof first) =>
        HarnessInstanceCatalogSchema.parse({
          detail: "Not installed",
          driverKind,
          harnessInstanceId: harness.id,
          models: [],
          status: "unavailable",
        });
      const full = Promise.withResolvers<readonly ReturnType<typeof catalogFor>[]>();
      const reconcile = vi
        .spyOn(runner.runtime, "reconcileHarnesses")
        .mockImplementation(async () => {
          if (failure) throw new Error("Cannot reconcile");
        });
      vi.spyOn(runner.runtime, "inspectHarnesses").mockImplementation(async (definitions) => {
        if (definitions.length === 2) return await full.promise;
        return definitions.map((definition) => catalogFor({ ...first, id: definition.id }));
      });
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "the Runner attachment");
        expect(host.agentsModules[0]).toMatchObject({ reconcileHarnessInspection: 1 });
        host.send(1, { harnesses, requestId: "full", type: "host.reconcile-harnesses" });
        host.send(1, {
          harnesses,
          inspect: [second.id],
          requestId: "targeted",
          type: "host.reconcile-harnesses",
        });
        host.send(1, {
          harnesses: [second],
          inspect: [],
          requestId: "retire",
          type: "host.reconcile-harnesses",
        });
        await host.until(
          () =>
            host.catalogs.some((response) => response.requestId === "targeted") &&
            host.catalogs.some((response) => response.requestId === "retire"),
          "targeted and retirement catalog responses",
        );
        expect(
          host.catalogs.find((response) => response.requestId === "targeted")?.catalogs,
        ).toMatchObject([
          { harnessInstanceId: second.id, status: failure ? "error" : "unavailable" },
        ]);
        expect(host.catalogs.find((response) => response.requestId === "retire")?.catalogs).toEqual(
          [],
        );
        if (!failure)
          expect(host.catalogs.some((response) => response.requestId === "full")).toBe(false);
        full.resolve(harnesses.map(catalogFor));
        await host.until(
          () => host.catalogs.some((response) => response.requestId === "full"),
          "the full catalog response",
        );
        expect(
          host.catalogs.find((response) => response.requestId === "full")?.catalogs,
        ).toHaveLength(2);
        expect(reconcile.mock.calls.map(([desired]) => desired)).toEqual([
          harnesses,
          harnesses,
          [second],
        ]);
        expect(runner.errors).toEqual([]);
      } finally {
        full.resolve([]);
        abort.abort(new Error("test complete"));
        await running;
        await runner.runtime.close();
        await host.close();
      }
    },
  );

  it.each([false, true])(
    "reports explicit reconciled acknowledgement for empty and inspect-none reconciliations when Host advertises support (failure: %s) (H3)",
    async (failure) => {
      const host = await fakeAgentsHost({ harnessCatalogReconciled: true });
      const runner = engineRecheckRunner(host.url, () => false);
      vi.spyOn(runner.runtime, "reconcileHarnesses").mockImplementation(async () => {
        if (failure) throw new Error("Cannot reconcile empty set");
      });
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "the Runner attachment");
        host.send(1, {
          harnesses: [],
          inspect: [],
          requestId: "empty-reconcile",
          type: "host.reconcile-harnesses",
        });
        await host.until(
          () => host.catalogs.some((response) => response.requestId === "empty-reconcile"),
          "empty reconciliation response",
        );
        expect(
          host.catalogs.find((response) => response.requestId === "empty-reconcile"),
        ).toMatchObject({
          catalogs: [],
          reconciled: !failure,
          requestId: "empty-reconcile",
          type: "runner.harness-catalog",
        });
      } finally {
        abort.abort(new Error("test complete"));
        await running;
        await runner.runtime.close();
        await host.close();
      }
    },
  );

  it("fences reconciliation deduplication across intervening authoritative reconciliations ([A] -> [A,B] -> [A]) (H3/H4)", async () => {
    const host = await fakeAgentsHost({ harnessCatalogReconciled: true });
    const runner = engineRecheckRunner(host.url, () => false);
    const profileA = {
      config: {} as unknown as RunnerConfig,
      driverKind,
      id: createId("harnessInstance"),
      name: "A",
      runtimeRevision: 1,
      sourceId: "test",
      stateKind: "ambient" as const,
    };
    const profileB = { ...profileA, id: createId("harnessInstance"), name: "B" };
    const catalogFor = (harness: typeof profileA) =>
      HarnessInstanceCatalogSchema.parse({
        detail: "Not installed",
        driverKind,
        harnessInstanceId: harness.id,
        models: [],
        status: "unavailable",
      });
    const appliedSets: HarnessInstanceId[][] = [];
    vi.spyOn(runner.runtime, "reconcileHarnesses").mockImplementation(async (desired) => {
      appliedSets.push(desired.map((item) => item.id));
    });
    const slowFirstInspection = Promise.withResolvers<readonly ReturnType<typeof catalogFor>[]>();
    let inspectCall = 0;
    vi.spyOn(runner.runtime, "inspectHarnesses").mockImplementation(async (definitions) => {
      inspectCall += 1;
      if (inspectCall === 1) return await slowFirstInspection.promise;
      return definitions.map((definition) => catalogFor({ ...profileA, id: definition.id }));
    });
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "the Runner attachment");
      // 1. Reconcile [A] with slow inspection remaining in flight.
      host.send(1, {
        harnesses: [profileA],
        inspect: [profileA.id],
        requestId: "reconcile-a-1",
        type: "host.reconcile-harnesses",
      });
      await vi.waitFor(() => expect(appliedSets).toEqual([[profileA.id]]));
      // 2. Intervening reconciliation adds B -> [A, B].
      host.send(1, {
        harnesses: [profileA, profileB],
        inspect: [],
        requestId: "reconcile-ab",
        type: "host.reconcile-harnesses",
      });
      await host.until(
        () => host.catalogs.some((response) => response.requestId === "reconcile-ab"),
        "[A, B] reconciliation response",
      );
      // 3. Subsequent reconciliation removes B -> [A] while reconcile-a-1 is STILL slow in flight.
      // Must NOT join reconcile-a-1; must run runtime.reconcileHarnesses([A]) again to retire B!
      host.send(1, {
        harnesses: [profileA],
        inspect: [profileA.id],
        requestId: "reconcile-a-2",
        type: "host.reconcile-harnesses",
      });
      await host.until(
        () => host.catalogs.some((response) => response.requestId === "reconcile-a-2"),
        "second [A] reconciliation response",
      );
      expect(appliedSets).toEqual([[profileA.id], [profileA.id, profileB.id], [profileA.id]]);
      expect(
        host.catalogs.find((response) => response.requestId === "reconcile-a-2"),
      ).toMatchObject({ reconciled: true });
      slowFirstInspection.resolve([catalogFor(profileA)]);
      await host.until(
        () => host.catalogs.some((response) => response.requestId === "reconcile-a-1"),
        "first [A] reconciliation response",
      );
    } finally {
      slowFirstInspection.resolve([]);
      abort.abort(new Error("test complete"));
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const)(
    "gates usage window providerIds (%s) and sign-in evidence (%s) on their own Host advertisements",
    async (usageWindowProviderIds, catalogSignInAge) => {
      const host = await fakeAgentsHost({
        ...(usageWindowProviderIds ? { usageWindowProviderIds: true } : {}),
        ...(catalogSignInAge ? { catalogSignInAge: true } : {}),
      });
      const runner = engineRecheckRunner(host.url, () => true);
      const driverKind = HarnessIdSchema.parse("antigravity");
      const harness = {
        config: {},
        driverKind,
        id: createId("harnessInstance"),
        name: "Antigravity",
        runtimeRevision: 1,
        sourceId: "oauth-personal",
        stateKind: "isolated" as const,
      };
      const age = vi.spyOn(runner.runtime, "signInAgeMs").mockReturnValue(4231);
      vi.spyOn(runner.runtime, "inspectHarnesses").mockResolvedValue([
        HarnessInstanceCatalogSchema.parse({
          connections: [
            {
              authKind: "subscription",
              connectionSlot: "primary",
              label: "Antigravity",
              status: "connected",
              usage: {
                limitReached: false,
                observedAt: "2026-11-01T00:00:00.000Z",
                windows: [
                  {
                    label: "Claude & GPT 5h",
                    providerIds: ["anthropic", "openai"],
                    resetsAt: "2026-11-01T05:00:00.000Z",
                    usedPercent: 100,
                  },
                ],
              },
            },
          ],
          continuationIdentity: {
            continuationKey: `runner:v1:${"a".repeat(43)}`,
            driverKind,
          },
          driverKind,
          harnessInstanceId: harness.id,
          models: [
            {
              acceptsImages: true,
              displayName: "Gemini 4 Neon",
              isDefault: true,
              modelId: "gemini-4-neon",
              options: [],
              providerId: "google",
            },
          ],
          setupMethods: [],
          status: "ready",
        }),
      ]);
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "the Runner attachment");
        host.send(1, {
          harnesses: [harness],
          requestId: "usage-compat",
          type: "host.inspect-harnesses",
        });
        await host.until(
          () => host.catalogs.some((response) => response.requestId === "usage-compat"),
          "the catalog response",
        );
        const reply = host.catalogs.find((response) => response.requestId === "usage-compat")!;
        if (catalogSignInAge) {
          expect(age).toHaveBeenCalledWith(harness.id, driverKind);
          expect(reply.catalogs[0]).toHaveProperty("signInAgeMs", 4231);
        } else {
          expect(age).not.toHaveBeenCalled();
          expect(reply.catalogs[0]).not.toHaveProperty("signInAgeMs");
        }
        const connection = reply.catalogs[0]?.connections[0];
        if (usageWindowProviderIds) {
          expect(connection?.usage?.windows).toEqual([
            {
              label: "Claude & GPT 5h",
              providerIds: ["anthropic", "openai"],
              resetsAt: "2026-11-01T05:00:00.000Z",
              usedPercent: 100,
            },
          ]);
        } else {
          // Older Hosts cannot represent provider-pool scopes; drop pool windows
          // instead of turning a 3P pool into an account-wide limit.
          expect(connection?.usage).toBeUndefined();
        }
        expect(runner.errors).toEqual([]);
      } finally {
        abort.abort(new Error("test complete"));
        await running;
        await runner.runtime.close();
        await host.close();
      }
    },
  );

  it.each([false, true] as const)(
    "gates catalog v2 wire fields on host.challenge harnessCatalogV2 (%s)",
    async (harnessCatalogV2) => {
      const host = await fakeAgentsHost(harnessCatalogV2 ? { harnessCatalogV2: true } : {});
      const runner = engineRecheckRunner(host.url, () => true);
      const driverKind = HarnessIdSchema.parse("fx");
      const harness = {
        config: {},
        driverKind,
        id: createId("harnessInstance"),
        name: "fx",
        runtimeRevision: 1,
        sourceId: "ambient",
        stateKind: "ambient" as const,
      };
      vi.spyOn(runner.runtime, "inspectHarnesses").mockResolvedValue([
        HarnessInstanceCatalogSchema.parse({
          completeness: "partial",
          connections: [
            {
              authKind: "subscription",
              connectionSlot: "primary",
              label: "fx",
              status: "connected",
            },
          ],
          continuationIdentity: {
            continuationKey: `runner:v1:${"b".repeat(43)}`,
            driverKind,
          },
          defaultAlias: {
            label: "Default (Claude Opus 5.5)",
            modelId: "gateway/anthropic/claude-opus-5.5",
            providerId: "anthropic",
          },
          driverKind,
          harnessInstanceId: harness.id,
          models: [
            {
              acceptsImages: true,
              aliases: ["opus"],
              displayName: "Claude Opus 5.5",
              isDefault: true,
              isLegacy: false,
              modelId: "gateway/anthropic/claude-opus-5.5",
              options: [],
              providerId: "anthropic",
              releasedAt: "2026-12-01",
              shortName: "Opus 5.5",
              subProviderId: "gateway",
            },
          ],
          setupMethods: [],
          status: "ready",
          subProviders: [{ id: "gateway", label: "AI Gateway" }],
          updateRequiredModels: [
            {
              displayName: "Future Model",
              minVersion: "2.0.0",
              modelId: "future-1",
              providerId: "anthropic",
              reason: "Update fx to 2.0.0",
            },
          ],
        }),
      ]);
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "the Runner attachment");
        host.send(1, {
          harnesses: [harness],
          requestId: "catalog-v2-compat",
          type: "host.inspect-harnesses",
        });
        await host.until(
          () => host.rawCatalogs.some((response) => response.requestId === "catalog-v2-compat"),
          "the raw catalog response",
        );
        const rawReply = host.rawCatalogs.find(
          (response) => response.requestId === "catalog-v2-compat",
        )!;
        const rawCatalog = (rawReply.catalogs as Record<string, unknown>[])[0]!;
        const rawModel = (rawCatalog.models as Record<string, unknown>[])[0]!;
        if (harnessCatalogV2) {
          expect(rawCatalog.completeness).toBe("partial");
          expect(rawCatalog.defaultAlias).toBeDefined();
          expect(rawCatalog.subProviders).toEqual([{ id: "gateway", label: "AI Gateway" }]);
          expect(rawCatalog.updateRequiredModels).toHaveLength(1);
          expect(rawModel.aliases).toEqual(["opus"]);
          expect(rawModel.shortName).toBe("Opus 5.5");
          expect(rawModel.subProviderId).toBe("gateway");
          expect(rawModel.releasedAt).toBe("2026-12-01");
          expect(rawModel.isLegacy).toBe(false);
        } else {
          expect("completeness" in rawCatalog).toBe(false);
          expect("defaultAlias" in rawCatalog).toBe(false);
          expect("subProviders" in rawCatalog).toBe(false);
          expect("updateRequiredModels" in rawCatalog).toBe(false);
          expect("aliases" in rawModel).toBe(false);
          expect("shortName" in rawModel).toBe(false);
          expect("subProviderId" in rawModel).toBe(false);
          expect("releasedAt" in rawModel).toBe(false);
          expect("isLegacy" in rawModel).toBe(false);
        }
        expect(runner.errors).toEqual([]);
      } finally {
        abort.abort(new Error("test complete"));
        await running;
        await runner.runtime.close();
        await host.close();
      }
    },
  );

  it("abandons a capability probe on socket close and negotiates again on reconnect", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const stalled = Promise.withResolvers<void>();
    vi.spyOn(runner.runtime, "harnessDrivers").mockImplementationOnce(async () => {
      host.cutHandshake();
      await stalled.promise;
      return [];
    });
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "attachment after the interrupted probe");
      expect(host.hellos).toHaveLength(1);
      expect(await host.firstAttach).toContain("run-events-v2");
    } finally {
      stalled.resolve();
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("releases a prepared account while another catalog is still pending", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const first = createId("harnessInstance");
    const other = createId("harnessInstance");
    const slow = Promise.withResolvers<void>();
    const notify = vi.spyOn(runner.runtime, "subscribeHarnessPreparation");
    const inspect = vi
      .spyOn(runner.runtime, "inspectHarnesses")
      .mockImplementation(async ([definition]) => {
        if (definition?.id === other) await slow.promise;
        return [];
      });
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.firstAttach;
      host.send(1, {
        harnesses: [
          {
            config: {},
            driverKind: "claude",
            id: other,
            name: "Slow",
            runtimeRevision: 1,
            sourceId: "claude",
            stateKind: "isolated",
          },
        ],
        requestId: "pending",
        type: "host.inspect-harnesses",
      });
      await vi.waitFor(() => expect(inspect).toHaveBeenCalled());
      const ready = notify.mock.calls[0]![0];
      ready(other);
      ready(first);
      await host.until(() => host.invalidations.length > 0, "first account readiness");
      expect(host.invalidations).toEqual([first]);
      slow.resolve();
      await host.until(() => host.invalidations.length === 2, "second account readiness");
      expect(host.invalidations).toEqual([first, other]);
    } finally {
      slow.resolve();
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("reports both Agent home settings", async () => {
    const homeDir = await realpath(await mkdtemp(join(tmpdir(), "opensteer-settings-")));
    await writeFile(
      join(homeDir, "settings.json"),
      JSON.stringify({
        backgroundModels: { naming: [{ engine: "codex" }] },
        taskTitleInstructions: "Lowercase only.",
      }),
    );
    const host = await fakeAgentsHost({
      agentHome: homeDir,
    });
    const runner = engineRecheckRunner(host.url, () => true, homeDir);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.settingsReports.length > 0, "the initial settings report");
      const report = host.settingsReports[0]!;
      expect(report.result).toEqual({
        status: "valid",
        settings: {
          taskTitleInstructions: "Lowercase only.",
          backgroundModels: { naming: [{ engine: "codex" }] },
        },
      });
      expect(runner.errors).toEqual([]);
    } finally {
      abort.abort(new Error("test complete"));
      await running;
      await runner.runtime.close();
      await host.close();
      await rm(homeDir, { force: true, recursive: true });
    }
  });

  it.each([
    { home: "a new Home's", retrying: false },
    { home: "an established", retrying: true },
  ])("says whether it tries again to prepare $home Agent home", async ({ retrying }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-home-unprepared-")));
    await writeFile(join(root, "file"), "not a folder");
    const host = await fakeAgentsHost({
      agentHome: join(root, "file", "home"),
      ...(retrying ? {} : { agentHomeIsProvisional: true }),
    });
    const runner = engineRecheckRunner(host.url, () => false, root);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await vi.waitFor(() =>
        expect(runner.logged).toContainEqual({ message: agentHomeUnpreparedMessage, retrying }),
      );
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("sends fenced Agent home instructions before attach and reports changes across reconnects", async () => {
    const homeDir = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-report-")));
    const file = join(homeDir, "AGENTS.md");
    await writeFile(file, "# Initial rules\n");
    const host = await fakeAgentsHost({ agentHome: homeDir });
    let installed = false;
    const runner = engineRecheckRunner(host.url, () => installed, homeDir);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.firstAttach;
      const first = host.instructionsReports[0]!;
      expect(first).toMatchObject({
        environmentId: runner.environmentId,
        connectionGeneration: 1,
        readSequence: 1,
        result: { status: "present", text: "# Initial rules\n" },
      });
      await rm(file);
      await host.until(
        () => host.instructionsReports.at(-1)?.result.status === "missing",
        "the file removal report",
      );
      expect(host.instructionsReports.at(-1)).toMatchObject({
        bootId: first.bootId,
        connectionId: first.connectionId,
        connectionLeaseId: first.connectionLeaseId,
        runnerId: first.runnerId,
        environmentId: first.environmentId,
        readSequence: expect.any(Number),
        result: { status: "missing" },
      });
      expect(host.instructionsReports.at(-1)!.readSequence).toBeGreaterThan(first.readSequence);

      await writeFile(file, "# Reconnected rules\n");
      installed = true;
      runner.connection.recheckEngines();
      await host.until(() => host.attaches.length === 2, "the reconnected Runner's attach");
      const reconnected = host.instructionsReports.find(
        (report) => report.connectionGeneration === 2,
      );
      expect(reconnected).toMatchObject({
        bootId: first.bootId,
        environmentId: runner.environmentId,
        readSequence: 1,
        result: { status: "present", text: "# Reconnected rules\n" },
      });
      expect(reconnected?.connectionId).not.toBe(first.connectionId);
      expect(reconnected?.connectionLeaseId).not.toBe(first.connectionLeaseId);
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
      await rm(homeDir, { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "reports an established Agent home as unusable on reconnect and observes it after recovery",
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-retry-")));
      const homeDir = join(root, "home");
      const moved = join(root, "moved");
      await mkdir(homeDir);
      await writeFile(join(homeDir, "AGENTS.md"), "# Prior rules\n");
      const host = await fakeAgentsHost({ agentHome: homeDir });
      let installed = false;
      const runner = engineRecheckRunner(host.url, () => installed, root);
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.firstAttach;
        expect(host.instructionsReports[0]?.result).toEqual({
          status: "present",
          text: "# Prior rules\n",
        });
        await rename(homeDir, moved);
        await symlink(moved, homeDir, "dir");
        installed = true;
        runner.connection.recheckEngines();
        await host.until(() => host.attaches.length === 2, "the reconnected Runner's attach");
        const failure = host.instructionsReports.find(
          (report) => report.connectionGeneration === 2,
        );
        expect(failure).toMatchObject({
          bootId: host.instructionsReports[0]?.bootId,
          connectionId: expect.any(String),
          connectionLeaseId: expect.any(String),
          environmentId: runner.environmentId,
          readSequence: 1,
          result: {
            status: "unusable",
            message: "Agent home could not be prepared on this computer.",
          },
        });

        await rm(homeDir);
        await rename(moved, homeDir);
        await writeFile(join(homeDir, "AGENTS.md"), "# Recovered rules\n");
        await host.until(
          () => host.instructionsReports.at(-1)?.result.status === "present",
          "the recovered instructions report",
        );
        expect(host.instructionsReports.at(-1)).toMatchObject({
          connectionGeneration: 2,
          connectionId: failure?.connectionId,
          readSequence: 2,
          result: { status: "present", text: "# Recovered rules\n" },
        });
      } finally {
        abort.abort();
        await running;
        await runner.runtime.close();
        await host.close();
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it.each([false, true])(
    "advertises configurable ACP accounts only to compatible Homes (reconciliation support %s)",
    async (supported) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const host = await fakeAgentsHost(supported ? { harnessCatalogReconciled: true } : {});
      const runner = engineRecheckRunner(host.url, () => true);
      const drivers = await runner.runtime.harnessDrivers();
      const acp = { ...drivers[0]!, driverKind: HarnessIdSchema.parse("acp") };
      const all = [...drivers, acp];
      vi.spyOn(runner.runtime, "harnessDrivers").mockResolvedValue(all);
      vi.spyOn(runner.runtime, "harnessDriverAvailability").mockReturnValue(all);
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "the first connection");
        expect(host.hellos[0]).toEqual(supported ? all : drivers);
        runner.connection.recheckEngines();
        vi.advanceTimersByTime(1_000);
        await host.until(() => host.heartbeats(1) === 1, "a heartbeat on the same connection");
        expect(host.hellos).toHaveLength(1);
      } finally {
        abort.abort();
        await running;
        await runner.runtime.close();
        await host.close();
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    "keeps the connection when a download changes sign-in methods or a driver learns to steer (live updates %s)",
    async (supported) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const host = await fakeAgentsHost(supported ? { harnessDriverUpdates: true } : {});
      const runner = engineRecheckRunner(host.url, () => true);
      const [base] = await runner.runtime.harnessDrivers();
      if (!base || base.readiness === "unavailable") throw new Error("Missing test driver");
      const initial = {
        ...base,
        driverKind: HarnessIdSchema.parse("antigravity"),
        sources: [...base.sources, { ...base.sources[0]!, sourceId: "enterprise" }],
      };
      vi.spyOn(runner.runtime, "harnessDrivers").mockResolvedValue([initial]);
      const updated = {
        ...initial,
        managedRuntime: { kind: "downloaded" as const, version: "1.5.32" },
        sources: base.sources,
      };
      const availability = vi
        .spyOn(runner.runtime, "harnessDriverAvailability")
        .mockReturnValue([updated]);
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "the first connection");
        runner.connection.recheckEngines();
        runner.connection.recheckEngines();
        availability.mockReturnValue([{ ...updated, steering: true }]);
        runner.connection.recheckEngines();
        vi.advanceTimersByTime(1_000);
        await host.until(
          () => host.heartbeats(1) === 1 || host.hellos.length > 1,
          "the next heartbeat or reconnect",
        );
        expect(host.hellos).toHaveLength(1);
        expect(host.driverUpdates).toEqual(
          supported
            ? [false, true].map((steering) =>
                expect.objectContaining({
                  driverKind: updated.driverKind,
                  managedRuntime: updated.managedRuntime,
                  sources: updated.sources,
                  steering,
                }),
              )
            : [],
        );
        expect(runner.errors).toEqual([]);
      } finally {
        abort.abort();
        await running;
        await runner.runtime.close();
        await host.close();
        vi.useRealTimers();
      }
    },
  );

  it("never reconnects while its engines are unchanged, and re-advertises one installed since its hello with its Runs held", async () => {
    // Only the heartbeat's interval is faked, so each heartbeat is one the test sends.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await fakeAgentsHost();
    let installed = false;
    const runner = engineRecheckRunner(host.url, () => installed);
    const heldRun = {
      bindingGeneration: 1,
      environmentId: runner.environmentId,
      nextOrdinal: 3,
      runId: createId("run"),
      terminal: false,
      threadId: createId("thread"),
    };
    vi.spyOn(runner.runtime, "attachInventory").mockReturnValue([heldRun]);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "the first connection");
      runner.connection.recheckEngines();
      // The heartbeat confirms the explicit recheck left this connection open.
      vi.advanceTimersByTime(1_000);
      await host.until(() => host.heartbeats(1) === 1, "a heartbeat on the first connection");
      expect(host.hellos).toHaveLength(1);
      expect(host.hellos[0]).toEqual([
        expect.objectContaining({ driverKind, readiness: "unavailable" }),
      ]);

      installed = true;
      runner.connection.recheckEngines();
      runner.connection.recheckEngines();
      await host.until(() => host.attaches.length === 2, "the recheck's reconnect");
      expect(host.hellos).toHaveLength(2);
      expect(host.hellos[1]).toEqual([
        expect.objectContaining({
          driverKind,
          readiness: "runtime-check",
          sources: [expect.objectContaining({ sourceId: "test", stateKinds: ["ambient"] })],
        }),
      ]);
      expect(host.attaches[1]).toEqual([heldRun]);
      runner.connection.recheckEngines();
      vi.advanceTimersByTime(1_000);
      await host.until(() => host.heartbeats(2) === 1, "a heartbeat on the second connection");
      expect(host.hellos).toHaveLength(2);
      expect(runner.errors).toEqual([]);
      expect(host.instructionsReports).toEqual([]);
    } finally {
      abort.abort(new Error("test complete"));
      await running;
      await runner.runtime.close();
      await host.close();
      vi.useRealTimers();
    }
  });

  it.each([true, false])("negotiates disk reports (%s)", async (acceptsWorkspaceDisk) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await fakeAgentsHost({ acceptsWorkspaceDisk });
    const disk = { freeBytes: 0, folders: [{ name: "project", bytes: 1024 }] };
    const laptop: RunnerMachineFacts = {
      cpuCount: 10,
      loadAverage1m: 2.35,
      memoryAvailableBytes: 6 * 1024 ** 3,
      memoryTotalBytes: 16 * 1024 ** 3,
      power: { batteryPercent: 84, source: "battery" },
    };
    const answers: (() => RunnerMachineFacts | undefined)[] = [
      () => laptop,
      () => ({ ...laptop, memoryAvailableBytes: 5 * 1024 ** 3, power: { source: "ac" } }),
      () => undefined,
      () => {
        throw new Error("sampler broke");
      },
      () => laptop,
    ];
    let sampled = 0;
    const runner = engineRecheckRunner(host.url, () => false, undefined, undefined, {
      workspaceDisk: () => disk,
      sample: () => answers[Math.min(sampled++, answers.length - 1)]!(),
    });
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "the first connection");
      for (let beat = 1; beat <= answers.length; beat += 1) {
        vi.advanceTimersByTime(1_000);
        await host.until(() => host.heartbeats(1) === beat, `heartbeat ${beat}`);
      }
      expect(host.capabilities[0]).toContain("workspace-disk-v1");
      expect(host.disks).toEqual(answers.map(() => (acceptsWorkspaceDisk ? disk : undefined)));
      expect(host.machines).toEqual([
        laptop,
        { ...laptop, memoryAvailableBytes: 5 * 1024 ** 3, power: { source: "ac" } },
        undefined,
        undefined,
        laptop,
      ]);
      // A heartbeat without facts is a heartbeat: the connection never went anywhere.
      expect(host.hellos).toHaveLength(1);
      expect(runner.errors).toEqual([]);
    } finally {
      abort.abort(new Error("test complete"));
      await running;
      await runner.runtime.close();
      await host.close();
      vi.useRealTimers();
    }
  });

  it("keeps the connection during trigger work and reconnects on an explicit recheck once idle", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await fakeAgentsHost();
    let installed = false;
    const runner = engineRecheckRunner(host.url, () => installed);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "the first connection");
      const triggerWork = vi
        .spyOn(runner.runtime, "activeTriggerOccurrenceIds")
        .mockReturnValue([createId("triggerOccurrence")]);
      installed = true;
      runner.connection.recheckEngines();
      vi.advanceTimersByTime(1_000);
      await host.until(() => host.heartbeats(1) === 1, "a heartbeat during trigger work");
      expect(host.hellos).toHaveLength(1);

      triggerWork.mockReturnValue([]);
      vi.advanceTimersByTime(1_000);
      await host.until(() => host.heartbeats(1) === 2, "a heartbeat after trigger work ended");
      expect(host.hellos).toHaveLength(1);
      runner.connection.recheckEngines();
      await host.until(() => host.hellos.length === 2, "the reconnect once trigger work ended");
      expect(host.hellos[1]).toEqual([
        expect.objectContaining({ driverKind, readiness: "runtime-check" }),
      ]);
    } finally {
      abort.abort(new Error("test complete"));
      await running;
      await runner.runtime.close();
      await host.close();
      vi.useRealTimers();
    }
  });

  it("waits while a command the Host sent is still queued, so nothing admitted is cancelled", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await fakeAgentsHost();
    let installed = false;
    const runner = engineRecheckRunner(host.url, () => installed);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    const reconcile = Promise.withResolvers<void>();
    try {
      await host.until(() => host.attaches.length === 1, "the first connection");
      const reconciling = Promise.withResolvers<void>();
      vi.spyOn(runner.runtime, "reconcileHarnesses").mockImplementation(async () => {
        reconciling.resolve();
        await reconcile.promise;
      });
      const requestId = randomUUID();
      host.send(1, { harnesses: [], requestId, type: "host.reconcile-harnesses" });
      await withTimeout(reconciling.promise, 2_000, {
        timeoutError: () => new Error("the reconcile never started"),
      });
      installed = true;
      runner.connection.recheckEngines();
      vi.advanceTimersByTime(1_000);
      await host.until(() => host.heartbeats(1) === 1, "a heartbeat while the queue is busy");
      expect(host.hellos).toHaveLength(1);

      reconcile.resolve();
      await host.until(
        () => host.catalogs.some((catalog) => catalog.requestId === requestId),
        "the queued reconcile response",
      );
      runner.connection.recheckEngines();
      await host.until(() => host.hellos.length === 2, "the reconnect once the queue drained");
    } finally {
      reconcile.resolve();
      abort.abort(new Error("test complete"));
      await running;
      await runner.runtime.close();
      await host.close();
      vi.useRealTimers();
    }
  });

  it("keeps a socket to a strict older Home open without sending home-files reports", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "runner-legacy-home-")));
    const host = await fakeAgentsHost(home);
    const runner = engineRecheckRunner(host.url, () => false, home);
    const outgoing = vi.spyOn(CausallyOrderedRunnerSink.prototype, "send");
    const handled = Promise.withResolvers<void>();
    const handle = AgentsWorkSession.prototype.handle;
    const incoming = vi
      .spyOn(AgentsWorkSession.prototype, "handle")
      .mockImplementation(async function (this: AgentsWorkSession, message) {
        await handle.call(this, message);
        if (message.type === "host.home-files.list") handled.resolve();
      });
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      const hello = await Promise.race([host.firstAttach, host.rejected]);
      expect(hello).toContain(agentHomeFilesCapability);
      expect(hello).toContain(triggerStopGenerationCapability);
      const sink = outgoing.mock.contexts.find(
        (context) => context instanceof CausallyOrderedRunnerSink,
      );
      if (!(sink instanceof CausallyOrderedRunnerSink)) throw new Error("Runner did not attach");
      const imagePath = join(home, `${"a".repeat(64)}.png`);
      await writeFile(imagePath, "image");
      await Promise.race([
        sink.publishOutputImage({ path: imagePath, mediaType: "image/png" }, abort.signal),
        host.rejected,
      ]);
      host.send(1, {
        limit: 1,
        offset: 0,
        pathSegmentsBase64: [],
        requestId: randomUUID(),
        type: "host.home-files.list",
      });
      await Promise.race([handled.promise, host.rejected]);
      expect(outgoing.mock.calls.map(([message]) => message.type)).not.toContain(
        "runner.home-files.result",
      );
      expect(runner.errors).toEqual([]);
    } finally {
      abort.abort();
      await running;
      outgoing.mockRestore();
      incoming.mockRestore();
      await runner.runtime.close();
      await host.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("replaces a silent open Host socket promptly when wake() is called", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true, undefined, 80);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      const beforeHeartbeats = host.heartbeats(1);

      runner.connection.wake();
      await host.until(() => host.heartbeats(1) > beforeHeartbeats, "wake heartbeat probe");
      // The fake host never answers heartbeats, so wake() replaces the silent socket.
      await host.until(() => host.hellos.length === 2, "immediate reconnect after silent wake");
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it.each([false, true])(
    "reconnects after waking past the lease when the old network cannot answer a close (heartbeat first: %s)",
    async (heartbeatFirst) => {
      const host = await fakeAgentsHost();
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const runner = engineRecheckRunner(host.url, () => true, undefined, 80);
      const abort = new AbortController();
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "first attach");
        host.pause(1);
        vi.setSystemTime(Date.now() + 10 * 60_000);
        if (heartbeatFirst) await vi.advanceTimersByTimeAsync(1_000);
        runner.connection.wake();
        await host.until(() => host.attaches.length === 2, "reattach after a long sleep");
      } finally {
        abort.abort();
        host.cutHandshake();
        await running;
        await runner.runtime.close();
        await host.close();
        vi.useRealTimers();
      }
    },
  );

  it("keeps the wake deadline if a delayed frame arrives on a closing socket", async () => {
    const host = await fakeAgentsHost();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const runner = engineRecheckRunner(host.url, () => true, undefined, 200);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      const oldRenewal = new Date(Date.now() + 120_000).toISOString();
      host.pause(1);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await vi.advanceTimersByTimeAsync(1_000);
      runner.connection.wake();
      // The return path delivers one queued frame from before suspend.
      // Home still cannot read the Runner's close, so no closing handshake.
      host.send(1, { connectionLeaseExpiresAt: oldRenewal, type: "host.connection.lease-renewed" });
      await host.until(() => host.attaches.length === 2, "reattach despite delayed renewal");
    } finally {
      abort.abort();
      host.cutHandshake();
      await running;
      await runner.runtime.close();
      await host.close();
      vi.useRealTimers();
    }
  });

  it("backs off when a reachable Home keeps refusing woken Runners", async () => {
    const host = await fakeAgentsHost();
    const group = Array.from({ length: 4 }, () => engineRecheckRunner(host.url, () => true));
    const abort = new AbortController();
    const running = group.map(({ connection }) => connection.run(abort.signal));
    try {
      await host.until(() => host.attaches.length === group.length, "first attaches");
      await Promise.all(group.map(({ connection }) => connection.sleep()));
      // If every computer makes a first try and two prompt retries, the next
      // upgrade is the first that succeeds. It should be outside the first second.
      host.refuseNext(group.length * 3);
      const wake = performance.now();
      for (const { connection } of group) connection.wakeFromSleep();
      await host.until(() => host.attaches.length > group.length, "reattach after refusals");
      expect(performance.now() - wake).toBeGreaterThanOrEqual(1_000);
    } finally {
      abort.abort();
      host.cutHandshake();
      await Promise.all(running);
      await Promise.all(group.map(({ runtime }) => runtime.close()));
      await host.close();
    }
  });

  it("leaves the Host for a sleep, stays away until the wake, and comes back at once", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      await runner.connection.sleep();
      runner.connection.wake();
      const back = vi.waitFor(() => expect(host.hellos).toHaveLength(2), { timeout: 700 });
      await expect(back).rejects.toThrow();
      expect(runner.errors).toEqual([]);
      const wake = performance.now();
      runner.connection.wakeFromSleep();
      await host.until(() => host.attaches.length === 2, "attach after the wake");
      expect(performance.now() - wake).toBeLessThan(400);
      await runner.connection.sleep();
    } finally {
      // A shutdown ends a Runner that is asleep.
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("counts a sign-in under way, and not another key for the same account", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const answer = Promise.withResolvers<never>();
    const handled = vi
      .spyOn(runner.runtime, "handleHarnessAuthentication")
      .mockReturnValue(answer.promise);
    const renews = vi.spyOn(runner.runtime, "renewsKey").mockReturnValue(true);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      const submit = {
        type: "host.harness-authentication",
        request: {
          action: "submit",
          driverKind,
          harnessInstanceId: createId("harnessInstance"),
          value: "key",
        },
      };
      host.send(1, { ...submit, requestId: "renewal" });
      await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(runner.connection.idleForUpdate()).toBe(true));
      renews.mockReturnValue(false);
      host.send(1, { ...submit, requestId: "sign-in" });
      await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(2));
      expect(runner.connection.idleForUpdate()).toBe(false);
    } finally {
      answer.reject(new Error("over"));
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("counts a file somebody opens there, and not the building of an interface", async () => {
    const host = await fakeAgentsHost({ acceptsHomeFiles: true });
    const runner = engineRecheckRunner(host.url, () => true);
    const asked = vi.spyOn(runner.runtime, "asked");
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      const revision = "a".repeat(40);
      const build = { type: "host.home-files.interface", custom: revision, release: revision };
      host.send(1, { ...build, requestId: randomUUID() });
      // The Home walks and stages the automatic rebuild after the build itself.
      host.send(1, {
        type: "host.home-files.list",
        root: "interface-update",
        requestId: randomUUID(),
        limit: 500,
        offset: 0,
        pathSegmentsBase64: [],
      });
      const requestId = randomUUID();
      host.send(1, {
        type: "host.home-files.download",
        root: "interface-update",
        purpose: "ui-build",
        requestId,
        pathSegmentsBase64: [Buffer.from("index.html").toString("base64url")],
        transfer: { id: randomUUID(), token: "t".repeat(43) },
      });
      host.send(1, { type: "host.home-files.cancel", requestId });
      const read = { type: "host.home-files.resolve", path: "~/notes.md", allowTilde: true };
      host.send(1, { ...read, requestId: randomUUID() });
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      expect(asked).toHaveBeenCalledOnce();
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("knocks after a wake until one connection comes through, and goes over that one", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    const real = net.connect;
    const knocks = vi.spyOn(net, "connect");
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      await runner.connection.sleep();
      const wake = performance.now();
      // Nothing comes back, not even a refusal. Then one is let through, and it shuts once more.
      const silent = () => Object.assign(new net.Socket(), { connecting: true });
      let through = 0;
      knocks.mockImplementation(((...input: Parameters<typeof real>) =>
        performance.now() - wake < 700 || (through += 1) > 1
          ? silent()
          : real(...input)) as typeof real);
      runner.connection.wakeFromSleep();
      await host.until(() => host.attaches.length === 2, "attach after the wake");
      const took = performance.now() - wake;
      expect(took).toBeGreaterThan(700);
      expect(took).toBeLessThan(1_200);
      expect(knocks.mock.calls.length).toBeGreaterThan(3);
      expect(runner.errors).toEqual([]);
      // Asleep again before it came through, it stays away.
      await runner.connection.sleep();
      knocks.mockImplementation(silent);
      runner.connection.wakeFromSleep();
      await vi.waitFor(() => expect(knocks.mock.lastCall).toBeDefined());
      knocks.mockClear();
      await vi.waitFor(() => expect(knocks).toHaveBeenCalled(), { timeout: 700 });
      await runner.connection.sleep();
      knocks.mockClear();
      await expect(
        vi.waitFor(() => expect(knocks).toHaveBeenCalled(), { timeout: 700 }),
      ).rejects.toThrow();
      expect(host.hellos).toHaveLength(2);
    } finally {
      knocks.mockRestore();
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("goes to sleep while it is still connecting", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await runner.connection.sleep();
      expect(host.attaches).toHaveLength(0);
      runner.connection.wakeFromSleep();
      await host.until(() => host.attaches.length === 1, "attach after the wake");
      expect(runner.errors).toEqual([]);
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("tries a connection anew that does not come up right after a wake", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      await runner.connection.sleep();
      host.refuseNext(2);
      host.loseNext(1);
      const wake = performance.now();
      runner.connection.wakeFromSleep();
      await vi.waitFor(() => expect(host.attaches).toHaveLength(2), { timeout: 4_000 });
      const took = performance.now() - wake;
      expect(took).toBeGreaterThan(2_000);
      expect(took).toBeLessThan(3_000);
      expect(runner.errors).toEqual([]);
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("probes the Host socket once it is in service when wake() arrived during setup", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true, undefined, 80);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      // Before the first attach there is no connection for wake() to probe.
      runner.connection.wake();
      await host.until(() => host.attaches.length === 1, "first attach");
      // The fake host never answers heartbeats, so the deferred probe replaces the socket.
      await host.until(() => host.hellos.length === 2, "reconnect after the deferred probe");
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it("keeps an open Host socket when any Host frame answers wake()", async () => {
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true, undefined, 200);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    try {
      await host.until(() => host.attaches.length === 1, "first attach");
      const beforeHeartbeats = host.heartbeats(1);

      runner.connection.wake();
      await host.until(() => host.heartbeats(1) > beforeHeartbeats, "wake heartbeat probe");
      const afterWakeHeartbeats = host.heartbeats(1);
      host.send(1, {
        connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        type: "host.connection.lease-renewed",
      });
      // Regular heartbeats run every 1_000ms (well past the 200ms wake probe window),
      // so seeing another heartbeat on generation 1 proves the socket stayed open.
      await host.until(
        () => host.heartbeats(1) > afterWakeHeartbeats,
        "subsequent heartbeat on kept socket",
      );
      expect(host.hellos).toHaveLength(1);
    } finally {
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  it.each(["in backoff", "during disconnect"])(
    "cuts reconnect backoff short when wake() is called %s",
    async (phase) => {
      const host = await fakeAgentsHost();
      const runner = engineRecheckRunner(host.url, () => true);
      const abort = new AbortController();
      const readyToWake = Promise.withResolvers<void>();
      const finishDisconnect = Promise.withResolvers<void>();
      const random = vi.spyOn(Math, "random").mockReturnValue(0);
      const connectionLost = runner.runtime.connectionLost.bind(runner.runtime);
      const drop = (generation: number) =>
        host.send(generation, {
          error: { code: "internal", message: "transient drop" },
          type: "host.error",
        });
      const running = runner.connection.run(abort.signal);
      try {
        await host.until(() => host.attaches.length === 1, "first attach");
        // Accumulate two failures without waiting for their jittered backoff.
        for (const generation of [1, 2]) {
          drop(generation);
          await host.until(
            () => host.attaches.length === generation + 1,
            `attach ${generation + 1}`,
          );
        }

        // The third failure would sleep for 3.96 seconds, longer than the attach wait.
        random.mockReturnValue(0.99);
        if (phase === "during disconnect") {
          vi.spyOn(runner.runtime, "connectionLost").mockImplementationOnce(async (sink) => {
            readyToWake.resolve();
            await finishDisconnect.promise;
            await connectionLost(sink);
          });
        } else {
          random.mockImplementationOnce(() => {
            readyToWake.resolve();
            return 0.99;
          });
        }
        drop(3);
        await withTimeout(readyToWake.promise, 2_000, {
          timeoutError: () => new Error(`Runner never reached ${phase}`),
        });
        runner.connection.wake();
        finishDisconnect.resolve();
        await host.until(() => host.attaches.length === 4, "attach after wake");
      } finally {
        random.mockRestore();
        abort.abort();
        finishDisconnect.resolve();
        await running;
        await runner.runtime.close();
        await host.close();
      }
    },
  );

  it("starts each outage's backoff afresh after a connection that served, and keeps growing it for one dropped sooner", async () => {
    // Only the clock a connection's service is measured by is fake; sockets and waits are real,
    // and every reconnect waits zero of its ceiling, which is 500 ms doubled per failure in a row.
    vi.useFakeTimers({ toFake: ["performance"] });
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const host = await fakeAgentsHost();
    const runner = engineRecheckRunner(host.url, () => true);
    const abort = new AbortController();
    const running = runner.connection.run(abort.signal);
    const serveThenClose = async (servedMs: number, code: number, reason: string) => {
      const generation = host.attaches.length;
      vi.advanceTimersByTime(servedMs);
      host.disconnect(generation, code, reason);
      await host.until(() => host.attaches.length === generation + 1, `attach ${generation + 1}`);
    };
    try {
      await host.until(() => host.attaches.length === 1, "first attach");

      // The Host restarts three times under a connection that served each time: every
      // disconnect is the first failure of its outage, never the second, third and fourth.
      for (let restart = 0; restart < 3; restart += 1)
        await serveThenClose(1_000, 1012, "Host restarting");
      expect(runner.attempts).toEqual([1, 1, 1]);

      // Within one outage the count still grows: the disconnect, then two refused attempts
      // while the Host is starting. The connection after them must serve its whole ceiling,
      // 4 s, before the next disconnect starts over.
      host.refuseNext(2);
      await serveThenClose(1_000, 1012, "Host restarting");
      expect(runner.attempts.slice(3)).toEqual([1, 2, 3]);
      await serveThenClose(4_000, 1012, "Host restarting");
      expect(runner.attempts.slice(6)).toEqual([1]);

      // A connection dropped before it has served its ceiling ended nothing: another Runner
      // holding this identity supersedes it each time, and the backoff keeps growing so the
      // two never take turns in a tight loop.
      for (const servedMs of [999, 1_999, 3_999])
        await serveThenClose(servedMs, 4001, "Runner reconnected");
      expect(runner.attempts.slice(7)).toEqual([2, 3, 4]);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
      abort.abort();
      await running;
      await runner.runtime.close();
      await host.close();
    }
  });

  function engineRecheckRunner(
    hostUrl: URL,
    installed: () => boolean,
    home?: string,
    wakeProbeTimeoutMs?: number,
    machineFacts?: MachineFactsSource,
    earlierBootsContained = false,
  ) {
    const registry = new HarnessRegistry();
    const driver: HarnessDriver = {
      accessModes: ThreadAccessModeSchema.options,
      capabilities: {
        approvals: false,
        attachments: false,
        interruption: false,
        mcpImageContent: false,
        resume: false,
        steering: false,
        toolCalls: false,
        userInput: false,
      },
      configSchema: z.strictObject({}),
      create: async () => Promise.reject(new Error("not used")),
      kind: driverKind,
      sources: [
        {
          fields: [],
          kind: "first-party",
          label: "Test source",
          quota: "none",
          sourceId: "test",
          stateKinds: ["ambient"],
        },
      ],
    };
    registry.registerDriver(
      driver,
      { status: "runtime-check" },
      {
        create: () => driver,
        locate: () => (installed() ? "/opt/engine-recheck-test/bin/engine" : undefined),
        missing: "The test engine is not installed.",
        scope: "all",
      },
    );
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const runtime = new RunnerRuntime({
      nativeFsHelperBinary: testNativeFsHelperBinary,
      nodeExecutable: process.execPath,
      agentSkills: testAgentSkills,
      hostTransport: createHostTransport({ hostOrigin: hostUrl, mode: "development" }),
      bootId,
      deploymentShape: serverDeploymentShape,
      environmentId,
      harnesses: registry,
      dataDirectory: home ?? "/tmp/opensteer-engine-recheck-test",
      privateStateDirectory: home
        ? join(home, "state")
        : "/tmp/opensteer-engine-recheck-test/state",
      browserHarnessExecutable: "/opt/opensteer/browser-harness",
      projectContinuationIdentity,
      agentHome: home
        ? new AgentHomeManager(runnerId, home)
        : {
            folder: async ({ path }) => path,
            prepare: async () => Promise.reject(new Error("not used")),
          },
    });
    const pair = generateKeyPairSync("ed25519");
    const identity = {
      createdAt: new Date().toISOString(),
      environmentId,
      lastConnectionGeneration: 0,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
      runnerId,
      version: 3 as const,
    };
    const errors: string[] = [];
    const logged: Array<{ readonly message: string; readonly retrying: unknown }> = [];
    /** The failure count each closed connection was logged with, which sets the next ceiling. */
    const attempts: number[] = [];
    const connection = new ReconnectingHostConnection({
      agents: {
        earlierBootsContained,
        runtime,
      },
      bootId,
      config: {
        browserBridge: undefined,
        dataDirectory: "/tmp/opensteer-engine-recheck-test",
        deploymentShape: serverDeploymentShape,
        enrollmentToken: "e".repeat(32),
        environmentId,
        hostUrl,
        maxConcurrentTriggerPrograms: 4,
        mode: "development",
        modules: ["agents"],
        name: "Engine recheck runner",
        nodeExecutable: process.execPath,
        runnerId,
        runnerKind: "main",
      } as unknown as RunnerConfig,
      identity,
      identityStore: {
        acceptHostConnection: async ({ connectionGeneration }) => ({
          ...identity,
          lastConnectionGeneration: connectionGeneration,
        }),
      },
      logger: {
        error: (message, details) => {
          errors.push(message);
          logged.push({ message, retrying: details?.retrying });
          if (typeof details?.attempt === "number") attempts.push(details.attempt);
        },
        info: () => undefined,
      },
      runtimeVersion: "test",
      ...(wakeProbeTimeoutMs !== undefined ? { wakeProbeTimeoutMs } : {}),
      ...(machineFacts ? { machineFacts } : {}),
    });
    return { attempts, connection, environmentId, errors, logged, runtime };
  }
});

/**
 * A Host that welcomes every hello and records, per connection, the engines it
 * advertised, the Runs it attached and how many heartbeats it sent.
 */
async function fakeAgentsHost(
  arg?:
    | string
    | {
        readonly agentHome?: string;
        readonly agentHomeIsProvisional?: true;
        readonly harnessCatalogReconciled?: true;
        readonly harnessCatalogV2?: true;
        readonly harnessDriverUpdates?: true;
        readonly legacyAgentHome?: string;
        readonly usageWindowProviderIds?: true;
        readonly catalogSignInAge?: true;
        readonly acceptsHomeFiles?: true;
        readonly acceptsWorkspaceDisk?: boolean;
      },
) {
  const legacyAgentHome = typeof arg === "string" ? arg : arg?.legacyAgentHome;
  const options = typeof arg === "object" && arg !== null ? arg : {};
  const agentHome = options.agentHome ?? legacyAgentHome;
  const unsupportedLegacyFrames = new Set([
    "runner.agent-home.report",
    "runner.output-image.publish",
    "runner.home-files.result",
  ]);
  const firstAttach = Promise.withResolvers<readonly string[]>();
  const rejected = Promise.withResolvers<never>();
  void rejected.promise.catch(() => undefined);
  const server = createServer();
  const webSockets = new WebSocketServer({
    path: "/internal/v1/runners",
    perMessageDeflate: false,
    server,
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as AddressInfo;
  const hellos: unknown[] = [];
  const driverUpdates: unknown[] = [];
  const advertisedCapabilities: (readonly string[])[] = [];
  const agentsModules: unknown[] = [];
  const catalogs: Extract<RunnerToHostMessage, { type: "runner.harness-catalog" }>[] = [];
  const rawCatalogs: Record<string, unknown>[] = [];
  const invalidations: string[] = [];
  const settingsReports: Extract<RunnerToHostMessage, { type: "runner.settings.report" }>[] = [];
  const instructionsReports: Extract<
    RunnerToHostMessage,
    { type: "runner.agent-instructions.report" }
  >[] = [];
  const attaches: unknown[] = [];
  const heartbeats = new Map<number, number>();
  const disks: unknown[] = [];
  const machines: (RunnerMachineFacts | undefined)[] = [];
  const connections = new Map<
    number,
    { readonly fence: Record<string, unknown>; readonly socket: import("ws").WebSocket }
  >();
  const waiters = new Set<{ readonly check: () => boolean; readonly resolve: () => void }>();
  let refusals = 0;
  let losses = 0;
  const observed = () => {
    for (const waiter of waiters) {
      if (!waiter.check()) continue;
      waiters.delete(waiter);
      waiter.resolve();
    }
  };
  webSockets.on("connection", (socket) => {
    if (refusals > 0) {
      refusals -= 1;
      socket.close(1013, "Host is starting");
      return;
    }
    if (losses > 0) {
      losses -= 1;
      return;
    }
    const generation = hellos.length + 1;
    socket.send(
      JSON.stringify({
        challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        hostSessionId: randomUUID(),
        nonce: randomUUID(),
        proofFormatVersion: 2,
        runEventsVersion: 2,
        ...(options.usageWindowProviderIds ? { usageWindowProviderIds: true } : {}),
        ...(options.harnessCatalogReconciled ? { harnessCatalogReconciled: true } : {}),
        ...(options.harnessCatalogV2 ? { harnessCatalogV2: true } : {}),
        ...(options.catalogSignInAge ? { catalogSignInAge: true } : {}),
        ...(options.harnessDriverUpdates ? { harnessDriverUpdates: true } : {}),
        type: "host.challenge",
      }),
    );
    let capabilities: readonly string[] = [];
    socket.on("message", (raw) => {
      const parsedJson = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const decoded = RunnerToHostMessageSchema.safeParse(parsedJson);
      if (!decoded.success) {
        rejected.reject(decoded.error);
        socket.close(1002, "Unsupported Runner frame");
        return;
      }
      const message = decoded.data;
      if (legacyAgentHome && unsupportedLegacyFrames.has(message.type)) {
        rejected.reject(new Error(`Older Home cannot parse ${message.type}`));
        socket.close(1002, "Unsupported Runner frame");
        return;
      }
      if (message.type === "runner.enroll" || message.type === "runner.authenticate") {
        capabilities = message.descriptor.capabilities;
        advertisedCapabilities.push(capabilities);
        hellos.push(message.descriptor.modules.agents?.harnessDrivers);
        agentsModules.push(message.descriptor.modules.agents);
        const fence = {
          bootId: message.descriptor.bootId,
          connectionGeneration: generation,
          connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
          connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
          runnerId: message.descriptor.runnerId,
        };
        connections.set(generation, { fence, socket });
        socket.send(
          JSON.stringify({
            ...fence,
            allowedModules: ["agents"],
            ...(agentHome ? { agentHome: { computerId: fence.runnerId, path: agentHome } } : {}),
            ...(options.agentHomeIsProvisional ? { agentHomeIsProvisional: true } : {}),
            connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            environmentIds: runnerEnvironmentIds(message.descriptor),
            ...(options.acceptsWorkspaceDisk ? { acceptsWorkspaceDisk: true } : {}),
            ...(options.acceptsHomeFiles ? { acceptsHomeFiles: true } : {}),
            heartbeatIntervalMs: 1_000,
            serverTime: new Date().toISOString(),
            type: "host.welcome",
          }),
        );
      } else if (message.type === "runner.executions.attach") {
        attaches.push(message.executions);
        firstAttach.resolve(capabilities);
      } else if (message.type === "runner.heartbeat") {
        heartbeats.set(generation, (heartbeats.get(generation) ?? 0) + 1);
        machines.push(message.machine);
        disks.push(message.workspaceDisk);
      } else if (message.type === "runner.harness-driver") {
        driverUpdates.push(message);
      } else if (message.type === "runner.harness-catalog") {
        catalogs.push(message);
        rawCatalogs.push(parsedJson);
      } else if (message.type === "runner.harness-catalog-invalidated") {
        invalidations.push(message.harnessInstanceId);
      } else if (message.type === "runner.settings.report") {
        settingsReports.push(message);
      } else if (message.type === "runner.agent-instructions.report") {
        instructionsReports.push(message);
      }
      observed();
    });
  });
  return {
    firstAttach: firstAttach.promise,
    rejected: rejected.promise,
    agentsModules,
    driverUpdates,
    invalidations,
    catalogs,
    rawCatalogs,
    settingsReports,
    instructionsReports,
    attaches,
    heartbeats: (generation: number) => heartbeats.get(generation) ?? 0,
    /** The machine facts each heartbeat carried, in order. */
    machines,
    disks,
    hellos,
    capabilities: advertisedCapabilities,
    /** Sends a fenced Host message on one connection. */
    send: (generation: number, message: Record<string, unknown>) => {
      const connection = connections.get(generation);
      if (!connection) throw new Error(`No connection ${generation}`);
      connection.socket.send(JSON.stringify({ ...connection.fence, ...message }));
    },
    cutHandshake: () => {
      for (const client of webSockets.clients) client.terminate();
    },
    /** The old network path goes silent, including the closing handshake. */
    pause: (generation: number) => connections.get(generation)!.socket.pause(),
    /** Closes one connection as the Host would. */
    disconnect: (generation: number, code: number, reason: string) => {
      const connection = connections.get(generation);
      if (!connection) throw new Error(`No connection ${generation}`);
      connection.socket.close(code, reason);
    },
    /** Closes the next `count` connections before challenging them, as a Host still starting. */
    refuseNext: (count: number) => {
      refusals = count;
    },
    /** The next connections open and hear nothing, as over a network that lost a packet. */
    loseNext: (count: number) => {
      losses = count;
    },
    /** Resolves once `check` holds after a frame, or fails naming what never happened. */
    until: (check: () => boolean, what: string): Promise<void> => {
      if (check()) return Promise.resolve();
      const reached = Promise.withResolvers<void>();
      waiters.add({ check, resolve: reached.resolve });
      return withTimeout(reached.promise, 2_000, {
        timeoutError: () => new Error(`${what} never happened`),
      });
    },
    url: new URL(`http://127.0.0.1:${address.port}`),
    close: async () => {
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolve) => webSockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function controlCommand(
  type: "request.resolve" | "run.interrupt" | "run.steer",
  ids: {
    readonly environmentId: EnvironmentId;
    readonly runId: RunId;
    readonly threadId: ThreadId;
  },
): RunnerCommand {
  const base = {
    commandId: createId("command"),
    correlationId: CorrelationIdSchema.parse(randomUUID()),
    environmentId: ids.environmentId,
  };
  switch (type) {
    case "run.interrupt":
      return { ...base, runId: ids.runId, threadId: ids.threadId, type };
    case "request.resolve":
      return {
        ...base,
        requestId: createId("request"),
        response: { kind: "choice", optionId: "allow" },
        runId: ids.runId,
        type,
      };
    case "run.steer":
      return {
        ...base,
        input: {
          author: { displayName: "User", kind: "human", principalId: "principal:test" },
          content: [{ text: "Please finish now", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
        runId: ids.runId,
        threadId: ids.threadId,
        type,
      };
  }
}

function terminalEvent(ids: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}): RunnerOperationalReport {
  // The connection fence belongs to the socket, so what the sink orders is the
  // unfenced report the Runtime produced.
  return {
    event: {
      bindingGeneration: 1,
      data: { status: "interrupted" },
      emittedAt: new Date().toISOString(),
      environmentId: ids.environmentId,
      ordinal: 1,
      runId: ids.runId,
      threadId: ids.threadId,
      type: "run.interrupted",
    },
    type: "runner.event",
  };
}

it("advertises compaction only for a qualifying installed Claude CLI", () => {
  const driver = (version?: string, readiness = "configured", kind = "claude") =>
    ({
      driverKind: kind,
      readiness,
      ...(version ? { installation: { version } } : {}),
    }) as unknown as RunnerHarnessDriver;
  for (const drivers of [
    [],
    [driver()],
    [driver("1.0.0")],
    [driver("99.0.0", "unavailable")],
    [driver("99.0.0", "configured", "codex")],
  ])
    expect(runnerCapabilities(drivers)).not.toContain("claude-compaction-v1");
  expect(runnerCapabilities([driver(harnessMinimumVersion("claude"))])).toContain(
    "claude-compaction-v1",
  );
  expect(runnerCapabilities()).toContain("plugin-sync-v1");
  expect(runnerCapabilities()).not.toContain("network-egress");
});

it("routes host.plugins.sync to pluginSync and sends fenced runner.plugins.sync-request when connected", async () => {
  const server = createServer();
  const webSockets = new WebSocketServer({ server, path: "/internal/v1/runners" });
  const receivedSyncRequests: RunnerToHostMessage[] = [];
  const appliedSyncs: unknown[] = [];
  const syncReceived = Promise.withResolvers<void>();
  const syncRequestReceived = Promise.withResolvers<void>();
  const runnerId = createId("runner");
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const pair = generateKeyPairSync("ed25519");
  const identity = {
    createdAt: new Date().toISOString(),
    environmentId: null,
    lastConnectionGeneration: 0,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
    runnerId,
    version: 3 as const,
  };
  let fence!: {
    bootId: string;
    connectionGeneration: number;
    connectionId: string;
    connectionLeaseId: string;
    runnerId: string;
  };
  webSockets.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        hostSessionId: randomUUID(),
        nonce: "n".repeat(32),
        proofFormatVersion: 2,
        runEventsVersion: 2,
        type: "host.challenge",
      }),
    );
    socket.on("message", (raw) => {
      const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString()));
      if (message.type === "runner.enroll" || message.type === "runner.authenticate") {
        fence = {
          bootId: message.descriptor.bootId,
          connectionGeneration: 1,
          connectionId: `rcn_${randomUUID()}`,
          connectionLeaseId: `rls_${randomUUID()}`,
          runnerId: message.descriptor.runnerId,
        };
        socket.send(
          JSON.stringify({
            ...fence,
            allowedModules: ["integrations"],
            connectionLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            environmentIds: runnerEnvironmentIds(message.descriptor),
            heartbeatIntervalMs: 60_000,
            runnerId: message.descriptor.runnerId,
            serverTime: new Date().toISOString(),
            type: "host.welcome",
          }),
        );
        socket.send(
          JSON.stringify({
            ...fence,
            chunkCount: 1,
            chunkIndex: 0,
            manifestId: "manifest-1",
            token: "sync-token-1",
            tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            type: "host.plugins.sync",
            versions: [
              {
                digest: "a".repeat(64),
                name: "demo-plugin",
                pluginId: "plugin-1",
              },
            ],
          }),
        );
      } else if (message.type === "runner.plugins.sync-request") {
        receivedSyncRequests.push(message);
        syncRequestReceived.resolve();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const hostUrl = new URL(`http://127.0.0.1:${address.port}`);
  const abort = new AbortController();
  const connected = Promise.withResolvers<void>();
  const connection = new ReconnectingHostConnection({
    bootId,
    config: {
      browserBridge: undefined,
      dataDirectory: "/tmp/opensteer-plugin-sync-test",
      deploymentShape: serverDeploymentShape,
      enrollmentToken: "e".repeat(32),
      hostUrl,
      maxConcurrentTriggerPrograms: 4,
      mode: "development",
      modules: ["integrations"],
      name: "Plugin sync test",
      nodeExecutable: process.execPath,
      runnerId,
      runnerKind: "local",
    } as unknown as RunnerConfig,
    hostTransport: createHostTransport({ hostOrigin: hostUrl, mode: "development" }),
    identity,
    identityStore: {
      acceptHostConnection: async ({ connectionGeneration }) => ({
        ...identity,
        lastConnectionGeneration: connectionGeneration,
      }),
    },
    integrationsModule: {
      descriptor: { platform: "darwin" },
      localMcp: new LocalMcpServers(),
      providers: [],
    },
    logger: { info: () => {}, error: () => {} },
    onConnected: () => connected.resolve(),
    pluginSync: {
      apply: (message) => {
        appliedSyncs.push(message);
        syncReceived.resolve();
      },
      close: async () => undefined,
      ensure: () => undefined,
    },
    runtimeVersion: "test",
  });
  // Calling before connecting is a safe no-op.
  connection.requestPluginSync();
  const running = connection.run(abort.signal);
  try {
    await withTimeout(connected.promise, 3_000, {
      timeoutError: () => new Error("Runner did not connect"),
    });
    await withTimeout(syncReceived.promise, 3_000, {
      timeoutError: () => new Error("Runner did not dispatch host.plugins.sync"),
    });
    expect(appliedSyncs).toHaveLength(1);
    expect(appliedSyncs[0]).toMatchObject({
      chunkCount: 1,
      chunkIndex: 0,
      manifestId: "manifest-1",
      token: "sync-token-1",
      type: "host.plugins.sync",
    });
    connection.requestPluginSync();
    await withTimeout(syncRequestReceived.promise, 3_000, {
      timeoutError: () => new Error("Runner did not send runner.plugins.sync-request"),
    });
    expect(receivedSyncRequests).toEqual([
      expect.objectContaining({
        ...fence,
        type: "runner.plugins.sync-request",
      }),
    ]);
  } finally {
    abort.abort(new Error("test complete"));
    connection.close();
    await running;
    for (const client of webSockets.clients) client.terminate();
    await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
