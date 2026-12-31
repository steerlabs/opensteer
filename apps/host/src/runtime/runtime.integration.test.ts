import { ofNoCompany } from "@opensteer/database/test-support/company";
import { asRemoteAccessStep } from "../access/remote-access-operation.test-support.js";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { testResourceData } from "../server/test-host-api-request.js";
import {
  connectCallerMachine,
  type CallerMachine,
  type MachineAccessWireHost,
} from "./machine-access-protocol.test-support.js";
import { initializePersonalState } from "./personal-state.js";
import { describe, onTestFinished } from "vitest";
import { HostedAccount } from "../browser/hosted-home.js";
import { sealOAuthBrokerPayload } from "@opensteer/control-plane-protocol/broker-sealing";

import { parseHostConfig, type HostConfig } from "@opensteer/config";
import {
  ControlPlaneAccountIdSchema,
  CompletePersonalHostAccountLinkResponseSchema,
  PersonalHostAccountLinkProofEnvelopeSchema,
  personalHostAccountLinkCompletionContext,
  PublishHostAuthorityRequestSchema,
  HostBrowserSessionsRequestSchema,
  personalHostAccessRouteEnvelopeSha256,
} from "@opensteer/control-plane-protocol";
import {
  everythingAgentGrant,
  EnvironmentIdSchema,
  HarnessIdSchema,
  ModelSelectionSchema,
  createId,
  harnessUsageLimitFailureCode,
  noBrowserSessionId,
  type EnvironmentId,
  type RunFailure,
  type ThreadId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  OpensteerStore,
  TriggerStore,
  createDatabase,
  findPersonalSettings,
} from "@opensteer/database";
import {
  createPersonalRunFixturePort,
  startPersonalQueuedRunFixture,
} from "@opensteer/database/test-support/personal-run";
import {
  testModelSelection as fixtureModel,
  testReadyHarnessCatalog,
} from "@opensteer/database/test-support/store";
import { HostDescriptorSchema, hostApiVersion } from "@opensteer/deployment-authority";
import {
  HarnessInstanceCatalogSchema,
  PersonalHostAccessRouteEnvelopeSchema,
  PersonalRemoteAccessStatusSchema,
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryWelcomeSchema,
  RunnerBootIdSchema,
  RunnerChallengeSchema,
  RunnerDescriptorSchema,
  RunnerEnrollmentCredentialSchema,
  createBrowserSessionId,
  hostApiVersionHeader,
  sessionExchangePath,
  type HostToRunnerMessage,
  type RunnerAuxiliaryChallenge,
  type RunnerConnectionFence,
  type RunnerDescriptor,
  runExecuteRequiredCapabilities,
  runnerPowerStateCapability,
} from "@opensteer/protocol";
import {
  canonicalRunnerPublicKeyPem,
  createRunnerAuthenticationSignature,
  createRunnerAuxiliarySignature,
  createRunnerEnrollmentSignature,
  hashRunnerEnrollmentToken,
  runnerPublicKeyFingerprint,
} from "@opensteer/runner-auth";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { gate } from "@opensteer/shared/test-support/observation";
import { SignJWT, exportJWK } from "jose";
import {
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backfillUsageLimitResetAt,
  endUsageLimitsAtSignIn,
} from "@opensteer/database/usage-limit-recovery";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { fetchWithExplicitHost } from "../access/session-exchange.test-support.js";
import {
  advanceExecutionClock,
  executionLeaseExpiresAt,
} from "../agents/execution-clock.test-support.js";
import {
  runnerReady,
  type RunnerReadinessSnapshot,
} from "../agents/runner-readiness.test-support.js";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";
import {
  createHostRuntime as productionHostRuntime,
  ensureDefaultHarnesses,
  type PersonalHostRuntime,
  type HostRuntimeOptions,
} from "./runtime.js";
import {
  resetMachineAccessDatabase,
  connectPrimary,
} from "./machine-access-protocol.test-support.js";
import { personalSettings } from "@opensteer/database";
async function createHostRuntime(config: HostConfig, options: HostRuntimeOptions = {}) {
  const host = await productionHostRuntime(config, options);
  if (host.kind !== "personal") throw new Error("Expected a personal Host");
  return host;
}
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

const evidenceRoot = join(
  process.env.OPENSTEER_TASK_MARKS_EVIDENCE_DIR ?? join(tmpdir(), "opensteer-task-marks"),
  "runtime",
  randomUUID(),
);
const accessToken = "access-".padEnd(40, "a");
const testModelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: { effort: "low" },
  providerId: "openai",
});
let ownerSessionHeaders: Record<string, string> | undefined;
let runnerToken = "";
let hostingEnvironmentId = createId("environment");

/** The one source the Codex driver in these cases declares it can drive. */
const openAiSource = {
  fields: [],
  kind: "first-party",
  label: "OpenAI",
  quota: "windows",
  sourceId: "openai",
  stateKinds: ["ambient", "isolated"],
} as const;
/** What the Claude driver declares, for the cases that advertise both engines. */
const anthropicSource = {
  fields: [],
  kind: "first-party",
  label: "Anthropic",
  quota: "windows",
  sourceId: "anthropic",
  stateKinds: ["ambient", "isolated"],
} as const;

integration("Host vertical slice", () => {
  let runtime: PersonalHostRuntime | undefined;
  let runnerSocket: WebSocket | undefined;
  let auxiliarySocket: WebSocket | undefined;
  let realtimeSocket: WebSocket | undefined;
  let dataDirectory: string | undefined;

  beforeAll(async () => {
    await mkdir(evidenceRoot, { recursive: true });
    console.info(`Task mark runtime receipts: ${evidenceRoot}`);
  });

  let accountCaller: CallerMachine | undefined;
  beforeEach(async () => {
    ownerSessionHeaders = undefined;
    runnerToken = "";
    hostingEnvironmentId = createId("environment");
    await resetMachineAccessDatabase(databaseUrl ?? "postgres://unconfigured");
  });

  afterEach(async () => {
    await accountCaller?.close();
    accountCaller = undefined;
    runnerSocket?.close();
    runnerSocket = undefined;
    auxiliarySocket?.close();
    auxiliarySocket = undefined;
    realtimeSocket?.close();
    realtimeSocket = undefined;
    await runtime?.close();
    runtime = undefined;
    if (dataDirectory) await rm(dataDirectory, { force: true, recursive: true });
    dataDirectory = undefined;
  });

  it("runs in Agent home and carries a Runner turn through durable projection", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-integration-"));
    const hostPort = await freePort();
    const config = testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9"));
    runtime = await createHostRuntime(config, {});
    await runtime.listen();
    const origin = config.canonicalOrigin.origin;
    await initializeOwnerSession(origin);

    const unauthorized = await testRpcRequest(origin, "personal.shell.get", {});
    expect(unauthorized.status).toBe(401);

    const runnerId = createId("runner");
    const environmentId = hostingEnvironmentId;
    const runnerConnection = await openRunnerSocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners`,
    );
    runnerSocket = runnerConnection.socket;
    respondToHarnessInspections(runnerSocket, readyCodexCatalog);
    const runnerEnrollment = await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId: `rbt_${randomUUID()}`,
        capabilities: ["filesystem", "network-egress"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        // What the computer says it is travels in the signed hello, so this
        // enrollment also proves a descriptor carrying it verifies.
        device: { form: "laptop", platform: "macos" },
        name: "Local runner",
        runnerId,
        runnerKind: "main",
        runtimeVersion: "integration",
        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      runnerConnection.challenge,
    );
    runnerSocket.send(
      JSON.stringify({
        ...runnerEnrollment.fence,
        modules: [
          {
            checkedAt: new Date().toISOString(),
            detail: null,
            module: "agents",
            readiness: "ready",
          },
        ],
        type: "runner.modules.report",
      }),
    );
    const bootstrap = await testRpcData(
      origin,
      "personal.shell.get",
      {},
      {
        headers: authorization(accessToken),
      },
    );
    expect(bootstrap.session.user.displayName).toBe("You");
    // This Host names no apex portal, so the config every client reads on boot
    // reports none and the web UI renders no way "up" out of a self-hosted
    // Deployment.
    const identity = await testResourceData(origin, "identity", {
      headers: authorization(accessToken),
    });
    expect(identity.identity).toMatchObject({
      deployment: { kind: "personal", name: null },
      portalOrigin: null,
    });
    const harness = await seededHarness(runtime.store, environmentId);
    // The durable default can exist while the Runner is still reporting its models.
    await vi.waitFor(
      async () => {
        const captured = await runtime!.store.database
          .selectFrom("harnessCatalogs")
          .select("catalog")
          .where("environmentId", "=", environmentId)
          .where("harnessInstanceId", "=", harness.id)
          .executeTakeFirst();
        expect(captured?.catalog.status).toBe("ready");
      },
      { timeout: 10_000 },
    );
    const harnessInstanceId = harness.id;

    const threadResult = await runtime.store.createThread({
      createdBy: bootstrap.session.user.id,
      environmentId,
      harnessInstanceId,
      idempotencyKey: "thread-1",
      modelSelection: testModelSelection,
      title: "Do the work",
    });
    const threadId = threadResult.thread.id;
    expect(threadResult.thread.accessMode).toBe("full-access");
    const accessModeUpdate = await testRpcData(
      origin,
      "commands.dispatch",
      {
        accessMode: "auto",
        idempotencyKey: "thread-access-1",
        threadId,
        type: "thread.access.update",
      },
      { headers: authorization(accessToken) },
    );
    if (accessModeUpdate.type !== "thread.access.update")
      throw new Error("Access command mismatch.");
    expect(accessModeUpdate.thread.accessMode).toBe("auto");

    realtimeSocket = await openWebSocket(`ws://127.0.0.1:${hostPort}/v1/realtime`, accessToken);
    await attachThreadSocket(realtimeSocket, threadId);
    const terminal = waitForRunItem(realtimeSocket, "completed");
    void terminal.catch(() => undefined);

    let resolveRunnerCommand!: () => void;
    let rejectRunnerCommand!: (error: unknown) => void;
    const runnerCommandHandled = new Promise<void>((resolve, reject) => {
      resolveRunnerCommand = resolve;
      rejectRunnerCommand = reject;
    });
    runnerSocket.on("message", (frame) => {
      const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
      if (message.type !== "host.command" || message.command.type !== "run.execute") return;
      const command = message.command;
      const fence = runnerFence(message);
      void (async () => {
        expect(command.context.accessMode).toBe("auto");
        runnerSocket?.send(
          JSON.stringify({
            ...fence,
            commandId: command.commandId,
            correlationId: command.correlationId,
            type: "runner.command-accepted",
          }),
        );
        // A Run on the Agent home computer works in Agent home; its Runner reads AGENTS.md itself.
        expect(command.workspace).toEqual({
          kind: "agent-home",
          folder: (await personalSettings(runtime!.store.database)).agentHome,
        });
        expect(runnerId).toBe(
          (await personalSettings(runtime!.store.database)).agentHome.computerId,
        );
        runnerSocket?.send(
          JSON.stringify({
            ...fence,
            bindingGeneration: command.context.bindingGeneration,
            harnessInstanceId: command.context.harnessInstanceId,
            providerSessionId: command.context.providerSessionId,
            providerSessionReference: "codex:00000000-0000-4000-8000-000000000001",
            runId: command.context.runId,
            threadId: command.context.threadId,
            type: "runner.session-bound",
          }),
        );
        const base = {
          bindingGeneration: command.context.bindingGeneration,
          emittedAt: new Date().toISOString(),
          environmentId,
          runId: command.context.runId,
          threadId: command.context.threadId,
        };
        const events = [
          { ...base, data: { status: "running" }, ordinal: 0, type: "run.started" },
          {
            ...base,
            data: {
              content: [{ text: "Finished through the Runner.", type: "text" }],
              messageId: createId("message"),
            },
            ordinal: 1,
            type: "assistant.message",
          },
          { ...base, data: { status: "completed" }, ordinal: 2, type: "run.completed" },
        ];
        for (const event of events) {
          runnerSocket?.send(JSON.stringify({ ...fence, event, type: "runner.event" }));
        }
        resolveRunnerCommand();
      })().catch(rejectRunnerCommand);
    });

    const turn = await testRpcData(
      origin,
      "commands.dispatch",
      {
        content: [{ text: "Please do the work", type: "text" }],
        idempotencyKey: "message-1",
        threadId,
        type: "thread.sendMessage",
      },
      { headers: authorization(accessToken) },
    );
    if (turn.type !== "thread.sendMessage" || !turn.run)
      throw new Error("Message command mismatch.");
    expect(turn.run.status).toBe("queued");
    expect(turn.run.accessMode).toBe("auto");
    await Promise.race([
      runnerCommandHandled,
      new Promise<never>((_resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Runner never handled host.command")),
          5_000,
        );
        timeout.unref();
      }),
    ]);
    const completed = await terminal;
    expect(completed).toMatchObject({ runId: turn.run.id, view: { status: "completed" } });
    const history = await testRpcData(
      origin,
      "thread.messages.list",
      { threadId },
      { headers: authorization(accessToken) },
    );
    expect(history.messages.at(-1)?.content).toEqual([
      { text: "Finished through the Runner.", type: "text" },
    ]);
    expect(
      (await runtime.store.getThreadForOwner(threadId, bootstrap.session.user.id))?.status,
    ).toBe("idle");
    const receipts = await runtime.store.database
      .selectFrom("runnerEventReceipts")
      .select("ordinal")
      .where("runId", "=", turn.run.id)
      .orderBy("ordinal")
      .execute();
    // The completed Run admitted three statements and keeps no receipts.
    expect(receipts).toEqual([]);
    expect(
      await runtime.store.database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", turn.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ nextRunnerOrdinal: 3 });
    const inventory = await testRpcData(
      origin,
      "machines.list",
      {},
      { headers: authorization(accessToken) },
    );
    expect(inventory.machines).toContainEqual(
      expect.objectContaining({
        // A Machine is the Runner: no prefix, no kind, and its modules carry
        // the readiness the machine itself reported.
        device: { form: "laptop", platform: "macos" },
        id: runnerId,
        modules: { agents: expect.objectContaining({ readiness: "ready" }) },
        ownership: "deployment",
        status: "online",
      }),
    );
    const revoked = await testRpcRequest(
      origin,
      "commands.dispatch",
      { idempotencyKey: "revoke-hosting-runner", machineId: runnerId, type: "machine.revoke" },
      { headers: authorization(accessToken) },
    );
    expect(revoked.status).toBe(403);
    expect(runnerConnection.socket.readyState).toBe(WebSocket.OPEN);
    expect(
      await runtime.store.database
        .selectFrom("runners")
        .select("revokedAt")
        .where("id", "=", runnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revokedAt: null });
  });

  it("starts the control plane without a Main Runner", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-missing-runner-token-"));
    const hostPort = await freePort();

    runtime = await createHostRuntime({
      ...testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    });
    await runtime.listen();
    await initializeOwnerSession(`http://127.0.0.1:${hostPort}`);

    const bootstrap = await testRpcData(
      `http://127.0.0.1:${hostPort}`,
      "personal.shell.get",
      {},
      {
        headers: authorization(accessToken),
      },
    );
    const noHome = { headers: authorization(accessToken) };
    const origin = `http://127.0.0.1:${hostPort}`;
    const { tabs } = await testResourceData(origin, "tab", noHome);
    expect(tabs).toEqual({ tabs: [], layout: { revision: 0, items: [] }, complete: true });
    expect(await testRpcData(origin, "tabs.state", {}, noHome)).toEqual(tabs);
    expect((await testResourceData(origin, "environment", noHome)).environments).toEqual([]);
    expect((await testResourceData(origin, "settings", noHome)).settings).toBeNull();
    expect(bootstrap.session.can).toMatchObject({ createTasks: false, useVoice: false });
  });

  it("starts before Personal setup and sweeps expired Workspace Requests after setup", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-retention-bootstrap-"));
    const config = testHostConfig(await freePort(), dataDirectory, new URL("http://127.0.0.1:9"));
    const intervals = vi.spyOn(globalThis, "setInterval");
    const hourlyTicks = await createHostRuntime(config)
      .then((host) => {
        runtime = host;
        return intervals.mock.calls
          .filter(([, delay]) => delay === 60 * 60 * 1_000)
          .map(([tick]) => tick);
      })
      .finally(() => intervals.mockRestore());
    expect(hourlyTicks.length).toBeGreaterThan(0);
    const host = runtime!;
    const { store } = host;
    await expect(findPersonalSettings(store.database)).resolves.toBeNull();

    await host.listen();
    await initializeOwnerSession(config.canonicalOrigin.origin);
    accountCaller = await attachHostingComputer(host, config, ownerSessionHeaders!);
    const { ownerId } = await vi.waitFor(() => personalSettings(store.database));
    const { threadId } = await createPersonalRunFixturePort(store).createTask({
      ownerId,
      suffix: "workspace-retention",
    });
    const { request } = await store.requests.create({
      callId: "retention-fixture",
      kind: "plugin.account",
      mode: "durable",
      originatingThreadId: threadId,
      originatingHomeKey: "retention-fixture",
      requestedBy: ownerId,
      requiredActor: "owner",
      payload: {
        kind: "plugin.account",
        plugin: "previously-removed-calendar",
        requirement: "calendar",
        scope: "user",
        consent: {
          digest: "a".repeat(64),
          sites: ["calendarmcp.googleapis.com"],
          credential: "sealed",
        },
      },
      presentation: {
        kind: "external",
        title: "Connect Calendar",
        detail: "Workspace fixture content",
        subject: { kind: "plugin.account", id: "previously-removed-calendar" },
      },
    });
    await store.requests.settlePluginRequest({
      requestId: request.id,
      decision: "declined",
      resolvedBy: ownerId,
    });
    await store.database
      .updateTable("requests")
      .set({ createdAt: new Date(Date.now() - 40 * 24 * 60 * 60_000) })
      .where("id", "=", request.id)
      .execute();
    for (const tick of hourlyTicks) tick();
    await vi.waitFor(async () => {
      const receipt = await store.requests.get(request.id);
      expect(receipt).toMatchObject({
        status: "declined",
        presentation: { title: "Plugin data expired" },
      });
      expect(JSON.stringify(receipt)).not.toContain("Workspace fixture content");
    });
  });

  it("settles already-revoked Run and retired Trigger attempts with contact loss on a different Runner boot", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-disconnect-boot-"));
    const port = await freePort();
    const config = testHostConfig(port, dataDirectory, new URL("http://127.0.0.1:9"));
    runtime = await createHostRuntime(config);
    await runtime.listen();
    const origin = config.canonicalOrigin.origin;
    await initializeOwnerSession(origin);
    const descriptor = agentsRunnerDescriptor({
      bootId: `rbt_${randomUUID()}`,
      environmentIds: [hostingEnvironmentId],
      harnessDrivers: [],
      name: "Disconnect fixture Runner",
      runnerId: createId("runner"),
      runnerKind: "main",
      runtimeVersion: "integration",
    });
    const initial = await connectPrimary(port, descriptor, { token: runnerToken });
    runnerSocket = initial.socket;
    const closed = waitForClose(initial.socket);
    initial.socket.close();
    await closed;
    runnerSocket = undefined;
    await runtime.close();
    runtime = undefined;

    const seedDatabase = ofNoCompany(createDatabase({ connectionString: config.databaseUrl }));
    const seedStore = new OpensteerStore(seedDatabase);
    const connections = new AgentConnectionStore(seedDatabase);
    const triggers = new TriggerStore(seedDatabase);
    let ownerId: import("@opensteer/core").UserId;
    let witness: {
      connectionId: string;
      runId: import("@opensteer/core").RunId;
      bindingGeneration: number;
      occurrenceId: import("@opensteer/core").TriggerOccurrenceId;
      executionGeneration: number;
      bootId: string;
    };
    try {
      const personal = await initializePersonalState(seedDatabase, {
        environmentId: hostingEnvironmentId,
        agentHome: config.personal!.agentHome,
      });
      if (!personal) throw new Error("Expected a configured Main Runner and owner");
      ({ ownerId } = await personalSettings(seedDatabase));
      const agent = await connections.create({
        userId: ownerId,
        label: "Agent",
        clientName: "Agent",
        accessMode: "full-access",
        grant: everythingAgentGrant,
        resource: `${origin}/mcp`,
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(await connections.connect(agent.id, { accessHash: randomUUID() })).toBe(true);
      const harness = await seedStore.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId: hostingEnvironmentId,
        name: "Offline fixture",
        stateKind: "isolated",
      });
      await seedStore.recordHarnessCatalogs({
        environmentId: hostingEnvironmentId,
        catalogs: [testReadyHarnessCatalog(harness.id)],
        expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
      });
      const { thread } = await seedStore.createThread({
        createdBy: ownerId,
        environmentId: hostingEnvironmentId,
        harnessInstanceId: harness.id,
        modelSelection: fixtureModel,
        idempotencyKey: "disconnect-boot-task",
        title: "Old work",
      });
      const turn = await seedStore.enqueueThreadInput({
        threadId: thread.id,
        requestedBy: ownerId,
        idempotencyKey: "disconnect-boot-run",
        content: [{ type: "text", text: "Old work" }],
        policy: "queue",
        source: { kind: "connection", connectionId: agent.id },
        authority: {
          kind: "connection",
          userId: ownerId,
          accessMode: "full-access",
          connectionId: agent.id,
        },
      });
      if (!turn.run) throw new Error("Expected a queued Run");
      const old = await startPersonalQueuedRunFixture(seedStore, turn.run.id, initial.bootId);
      const { trigger } = await triggers.create({
        actorThreadId: null,
        actorConnectionId: agent.id,
        anchorThreadId: thread.id,
        createdBy: ownerId,
        idempotencyKey: "disconnect-boot-trigger",
        name: "Old automation",
        script: {
          interpreter: null,
          text: "console.log('ok')",
        },
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
        },
      });
      const occurrence = await triggers.enqueueManual({
        actorThreadId: null,
        ownerId,
        triggerId: trigger.id,
      });
      expect(
        await seedStore.claimCommand(occurrence.commandId, "disconnect-boot-trigger"),
      ).not.toBeNull();
      const attempt = await triggers.startExecution({
        commandId: occurrence.commandId,
        runnerBootId: old.runnerBootId,
        runnerId: descriptor.runnerId,
      });
      await seedStore.retryCommand(
        occurrence.commandId,
        new Error("Retried without an end report"),
      );
      await connections.revoke(ownerId, agent.id);
      expect(await seedStore.driveConnectionCleanups()).toEqual({ failures: [], settled: [] });
      expect(await connections.list(ownerId, { includeRevoked: true })).toMatchObject([
        { id: agent.id, state: "stopping", lastActionUncertain: false },
      ]);
      witness = {
        connectionId: agent.id,
        runId: old.runId,
        bindingGeneration: old.bindingGeneration,
        occurrenceId: occurrence.id,
        executionGeneration: attempt.executionGeneration,
        bootId: old.runnerBootId,
      };
    } finally {
      await seedDatabase.destroy();
    }

    runtime = await createHostRuntime(withoutInitialOwner(config));
    await runtime.listen();
    const current = await connectPrimary(
      port,
      { ...descriptor, bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`) },
      { privateKey: initial.privateKey },
    );
    runnerSocket = current.socket;
    expect(current.bootId).not.toBe(witness.bootId);
    const receipt = await testRpcData(
      origin,
      "commands.dispatch",
      {
        type: "connection.revoke",
        connectionId: witness.connectionId,
        idempotencyKey: "resume-disconnect-boot",
      },
      { headers: authorization(accessToken) },
    );
    expect(receipt).toMatchObject({ type: "connection.revoke" });
    const liveDatabase = runtime.store.database;
    // The receipt does not wait for the settle: when another pass of this Home (the maintenance
    // pass the new boot's attach woke) holds the connection's cleanup claim, the command's own pass
    // skips and the holder records the contact loss. Completing the cleanup is the settle's last
    // write, and it is written only once no attempt is outstanding.
    await waitForCondition(
      async () =>
        (
          await liveDatabase
            .selectFrom("agentConnections")
            .select("cleanupCompletedAt")
            .where("id", "=", witness.connectionId)
            .executeTakeFirstOrThrow()
        ).cleanupCompletedAt !== null,
    );
    const evidence = {
      runnerBootId: witness.bootId,
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: expect.any(Date),
    };
    expect(
      await liveDatabase
        .selectFrom("runAttempts")
        .select(["runnerBootId", "terminalEvidenceAt", "contactLostAt"])
        .where("runId", "=", witness.runId)
        .where("bindingGeneration", "=", witness.bindingGeneration)
        .executeTakeFirstOrThrow(),
    ).toEqual(evidence);
    expect(
      await liveDatabase
        .selectFrom("triggerOccurrenceAttempts")
        .select(["runnerBootId", "terminalEvidenceAt", "contactLostAt"])
        .where("occurrenceId", "=", witness.occurrenceId)
        .where("executionGeneration", "=", witness.executionGeneration)
        .executeTakeFirstOrThrow(),
    ).toEqual(evidence);
    expect(
      await new AgentConnectionStore(liveDatabase).list(ownerId, { includeRevoked: true }),
    ).toMatchObject([{ id: witness.connectionId, state: "stopped", lastActionUncertain: true }]);
  });

  it("restarts Host and local Runner without the enrollment token or any Account browser probe", async () => {
    const probes = vi.spyOn(HostedAccount.prototype, "placement");
    onTestFinished(() => {
      probes.mockRestore();
    });
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-runner-token-removal-"));
    const firstPort = await freePort();
    runtime = await createHostRuntime(
      testHostConfig(firstPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();
    await initializeOwnerSession(`http://127.0.0.1:${firstPort}`);
    const runnerId = createId("runner");
    const environmentId = hostingEnvironmentId;
    const connection = await openRunnerSocket(`ws://127.0.0.1:${firstPort}/internal/v1/runners`);
    runnerSocket = connection.socket;
    const firstDescriptor = agentsRunnerDescriptor({
      bootId: `rbt_${randomUUID()}`,
      capabilities: ["filesystem"],
      environmentIds: [environmentId],
      harnessDrivers: [
        {
          accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
          driverKind: "codex",
          readiness: "configured",
          sources: [openAiSource],
        },
      ],
      name: "Local Runner",
      runnerId,
      runnerKind: "main",
      runtimeVersion: "integration",

      workspaceBackings: ["local-directory"],
      localStorage: null,
    });
    const runnerKeys = await enrollRunnerSocket(
      connection.socket,
      firstDescriptor,
      runnerToken,
      connection.challenge,
    );
    const closed = waitForClose(connection.socket);
    connection.socket.close();
    await closed;
    runnerSocket = undefined;
    await runtime.close();
    runtime = undefined;

    const secondPort = firstPort;
    runtime = await createHostRuntime(
      withoutInitialOwner(testHostConfig(secondPort, dataDirectory, new URL("http://127.0.0.1:9"))),
    );
    await runtime.listen();
    await expect(runtime.store.runnerForAuthentication(runnerId)).resolves.toMatchObject({
      runnerId,
      runnerKind: "main",
    });

    const reconnect = await openRunnerSocket(`ws://127.0.0.1:${secondPort}/internal/v1/runners`);
    runnerSocket = reconnect.socket;
    const challenge = RunnerChallengeSchema.parse(reconnect.challenge);
    // The same computer on a new boot: its modules are unchanged, so only the
    // boot identity moves.
    const reconnectDescriptor = RunnerDescriptorSchema.parse({
      ...firstDescriptor,
      bootId: `rbt_${randomUUID()}`,
    });
    reconnect.socket.send(
      JSON.stringify({
        challengeId: challenge.challengeId,
        descriptor: reconnectDescriptor,
        signature: createRunnerAuthenticationSignature(runnerKeys.privateKey, {
          challenge,
          descriptor: reconnectDescriptor,
        }),
        proofFormatVersion: 2,
        type: "runner.authenticate",
      }),
    );
    const welcome = await waitForMessage(
      reconnect.socket,
      (message) => message.type === "host.welcome",
    );
    expect(welcome).toMatchObject({ connectionGeneration: 2, runnerId, type: "host.welcome" });
    expect(probes).toHaveBeenCalledTimes(0);
  });

  it("lets the task that woke a computer start before it asks every engine again, but not a person who opens the models", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-slept-in-memory-"));
    const hostPort = await freePort();
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();
    await initializeOwnerSession(`http://127.0.0.1:${hostPort}`);
    const environmentId = hostingEnvironmentId;
    const url = `ws://127.0.0.1:${hostPort}/internal/v1/runners`;
    const descriptor = agentsRunnerDescriptor({
      bootId: `rbt_${randomUUID()}`,
      capabilities: ["filesystem", runnerPowerStateCapability],
      environmentIds: [environmentId],
      harnessDrivers: [
        {
          accessModes: ["full-access"],
          driverKind: "codex",
          readiness: "configured",
          sources: [openAiSource],
        },
      ],
      name: "Cloud Computer",
      runnerId: createId("runner"),
      runnerKind: "main",
      runtimeVersion: "integration",
      workspaceBackings: ["local-directory"],
      localStorage: null,
    });
    descriptor.modules.agents!.reconcileHarnessInspection = 1;
    /** What the Home asked an engine itself, not only which engines it wants. */
    const asked: string[] = [];
    const listen = (socket: WebSocket) => {
      socket.on("message", (frame: WebSocket.RawData) => {
        const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
        if (
          message.type === "host.inspect-harnesses" ||
          (message.type === "host.reconcile-harnesses" && message.inspect?.length !== 0)
        )
          asked.push(message.type);
      });
      respondToHarnessInspections(socket, readyCodexCatalog);
    };
    const first = await openRunnerSocket(url);
    runnerSocket = first.socket;
    listen(first.socket);
    const { fence, privateKey } = await enrollRunnerSocket(
      first.socket,
      descriptor,
      runnerToken,
      first.challenge,
    );
    const { store } = runtime;
    await expect
      .poll(
        async () => (await store.listHarnessCatalogs([environmentId])).map((c) => c.catalog.status),
        { timeout: 10_000 },
      )
      .toEqual(["ready"]);
    const connect = async (bootId: string) => {
      const next = await openRunnerSocket(url);
      runnerSocket = next.socket;
      listen(next.socket);
      asked.length = 0;
      const challenge = RunnerChallengeSchema.parse(next.challenge);
      const again = RunnerDescriptorSchema.parse({ ...descriptor, bootId });
      next.socket.send(
        JSON.stringify({
          challengeId: challenge.challengeId,
          descriptor: again,
          signature: createRunnerAuthenticationSignature(privateKey, {
            challenge,
            descriptor: again,
          }),
          proofFormatVersion: 2,
          type: "runner.authenticate",
        }),
      );
      const welcome = (await waitForMessage(
        next.socket,
        (message) => message.type === "host.welcome",
      )) as unknown as RunnerConnectionFence;
      next.socket.send(
        JSON.stringify({
          ...runnerFence(welcome),
          complete: true,
          executions: [],
          type: "runner.executions.attach",
        }),
      );
      return { fence: runnerFence(welcome), socket: next.socket };
    };
    const sleep = async (socket: WebSocket, current: RunnerConnectionFence) => {
      socket.send(JSON.stringify({ ...current, type: "runner.power.sleeping" }));
      const closed = waitForClose(socket);
      socket.close();
      await closed;
    };
    await sleep(first.socket, fence);
    const woken = await connect(descriptor.bootId);
    await expect(
      vi.waitFor(() => expect(asked).not.toHaveLength(0), { timeout: 1_500 }),
    ).rejects.toThrow();
    // The person opens the models. This sleep was shorter than any real one, and the Home asks an
    // engine at most every 15 seconds.
    await store.database
      .updateTable("harnessCatalogs")
      .set({ capturedAt: new Date(Date.now() - 60_000) })
      .execute();
    await testRpcData(
      `http://127.0.0.1:${hostPort}`,
      "harness.catalog.refresh",
      { environmentId },
      { headers: authorization(accessToken) },
    );
    expect(asked).not.toHaveLength(0);
    // Another process knows nothing of what this one had confirmed.
    await sleep(woken.socket, woken.fence);
    await connect(`rbt_${randomUUID()}`);
    await vi.waitFor(() => expect(asked).not.toHaveLength(0), { timeout: 5_000 });
  });

  it("refreshes a catalog after Runner invalidation's first recapture fails", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-invalidation-recovery-"));
    const hostPort = await freePort();
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();
    await initializeOwnerSession(`http://127.0.0.1:${hostPort}`);
    const environmentId = hostingEnvironmentId;
    const connection = await openRunnerSocket(`ws://127.0.0.1:${hostPort}/internal/v1/runners`);
    runnerSocket = connection.socket;
    let signedIn = false;
    let fence: RunnerConnectionFence | undefined;
    runnerSocket.on("message", (frame: WebSocket.RawData) => {
      const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
      if (message.type === "host.command") {
        // An idle Runner still acknowledges profile/watch reconciliation.
        connection.socket.send(
          JSON.stringify({
            ...runnerFence(message),
            commandId: message.command.commandId,
            correlationId: message.command.correlationId,
            type: "runner.command-accepted",
          }),
        );
      }
      if (
        message.type === "host.reconcile-harnesses" ||
        message.type === "host.inspect-harnesses"
      ) {
        fence = runnerFence(message);
      }
    });
    const stopCatalogResponder = respondToHarnessInspections(runnerSocket, (harness) =>
      signedIn
        ? readyCodexCatalog(harness)
        : HarnessInstanceCatalogSchema.parse({
            detail: "Sign in externally",
            driverKind: harness.driverKind,
            harnessInstanceId: harness.id,
            models: [],
            setupMethods: [],
            status: "authentication-required",
          }),
    );
    await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId: `rbt_${randomUUID()}`,
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        name: "Invalidation recovery Runner",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "integration",
        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      connection.challenge,
    );
    const store = runtime.store;
    const catalogs = () => store.listHarnessCatalogs([environmentId]);
    await expect
      .poll(async () => (await catalogs())[0]?.catalog.status, { timeout: 10_000 })
      .toBe("authentication-required");
    const stored = (await catalogs())[0]!;
    expect(fence).toBeDefined();
    runnerSocket.send(
      JSON.stringify({
        ...fence,
        modules: [
          {
            checkedAt: new Date().toISOString(),
            detail: null,
            module: "agents",
            readiness: "ready",
          },
        ],
        type: "runner.modules.report",
      }),
    );
    const capture = vi
      .spyOn(store, "recordHarnessCatalogs")
      .mockRejectedValueOnce(new Error("Injected invalidation capture failure"));
    signedIn = true;
    runnerSocket.send(
      JSON.stringify({
        ...fence,
        harnessInstanceId: stored.harnessInstanceId,
        type: "runner.harness-catalog-invalidated",
      }),
    );
    await expect.poll(() => capture.mock.calls.length, { timeout: 10_000 }).toBeGreaterThan(0);
    // The failed recapture leaves a retry owed, so the catalog returns without a person asking.
    await expect
      .poll(async () => (await catalogs())[0]?.catalog.status, { timeout: 10_000 })
      .toBe("ready");
    try {
      await testRpcData(
        `http://127.0.0.1:${hostPort}`,
        "harness.catalog.refresh",
        { environmentId, harnessInstanceId: stored.harnessInstanceId },
        { headers: authorization(accessToken) },
      );
      expect((await catalogs())[0]?.catalog.status).toBe("ready");
    } finally {
      stopCatalogResponder();
    }
    const artifactDirectory =
      process.env.OPENSTEER_ENGINE_INSPECTION_ARTIFACT_DIR ??
      (await mkdtemp(join(tmpdir(), "opensteer-invalidation-evidence-")));
    await mkdir(artifactDirectory, { recursive: true });
    await writeFile(
      join(artifactDirectory, "recapture-runner-invalidation.json"),
      JSON.stringify(
        {
          before: stored,
          after: await catalogs(),
          captureAttempts: capture.mock.calls.length,
        },
        null,
        2,
      ) + "\n",
    );
  }, 75_000);

  it("returns a structured authentication rejection before closing a Runner socket", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-runner-auth-rejection-"));
    const hostPort = await freePort();
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();

    const connection = await openRunnerSocket(`ws://127.0.0.1:${hostPort}/internal/v1/runners`);
    runnerSocket = connection.socket;
    const challenge = RunnerChallengeSchema.parse(connection.challenge);
    const descriptor = agentsRunnerDescriptor({
      bootId: `rbt_${randomUUID()}`,
      capabilities: ["filesystem"],
      environmentIds: [createId("environment")],
      harnessDrivers: [
        {
          accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
          driverKind: "codex",
          readiness: "configured",
          sources: [openAiSource],
        },
      ],
      name: "Unknown persisted Runner",
      runnerId: createId("runner"),
      runnerKind: "main",
      runtimeVersion: "integration",

      workspaceBackings: ["local-directory"],
      localStorage: null,
    });
    const pair = generateKeyPairSync("ed25519");
    const rejected = waitForMessage(connection.socket, (message) => message.type === "host.error");
    connection.socket.send(
      JSON.stringify({
        challengeId: challenge.challengeId,
        descriptor,
        signature: createRunnerAuthenticationSignature(pair.privateKey, {
          challenge,
          descriptor,
        }),
        proofFormatVersion: 2,
        type: "runner.authenticate",
      }),
    );

    await expect(rejected).resolves.toMatchObject({
      error: {
        code: "forbidden",
        message: "Runner authentication failed",
        retryable: false,
      },
      type: "host.error",
    });
  });

  it("advertises AI-engine readiness and admits only compatible new Thread placements", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-placement-integration-"));
    const hostPort = await freePort();
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();
    const origin = `http://127.0.0.1:${hostPort}`;
    await initializeOwnerSession(origin);

    const runnerId = createId("runner");
    const environmentId = hostingEnvironmentId;
    const runnerConnection = await openRunnerSocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners`,
    );
    runnerSocket = runnerConnection.socket;
    // A real Runner can answer for its AI engines from the moment it connects,
    // which is exactly when the Host captures the catalog it will serve after
    // the Runner goes away.
    const stopCatalogResponder = respondToHarnessInspections(runnerSocket, (harness) =>
      HarnessInstanceCatalogSchema.parse(
        harness.driverKind === "claude"
          ? {
              continuationIdentity: {
                continuationKey: "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
                driverKind: harness.driverKind,
              },
              driverKind: harness.driverKind,
              harnessInstanceId: harness.id,
              models: [
                {
                  displayName: "Claude Sonnet",
                  isDefault: true,
                  modelId: "sonnet",
                  options: [],
                  providerId: "anthropic",
                },
              ],
              status: "ready" as const,
            }
          : {
              detail: "Codex is not signed in",
              driverKind: harness.driverKind,
              harnessInstanceId: harness.id,
              models: [],
              setupMethods: [],
              status: "authentication-required" as const,
            },
      ),
    );
    await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId: `rbt_${randomUUID()}`,
        capabilities: ["filesystem"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            driverKind: "codex",
            readiness: "unavailable",
            reason: "Codex is not signed in",
          },
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "claude",
            note: "Checked when work starts",
            readiness: "runtime-check",
            sources: [anthropicSource],
          },
        ],
        name: "Local work location",
        runnerId,
        runnerKind: "main",
        runtimeVersion: "integration",

        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      runnerConnection.challenge,
    );
    const ownerId = await administratorId(runtime.store);
    await vi.waitFor(() => personalSettings(runtime!.store.database), {
      timeout: 5_000,
      interval: 25,
    });
    // A driver the Runner reports as unavailable is not seeded a default
    // profile, and adding one is refused: an engine the Runner cannot run has
    // no source to validate against. This case's unavailable account is one
    // that existed before the Runner stopped offering the engine, which is
    // the only way such an account comes to be.
    const seeded = await vi.waitFor(
      async () => {
        const rows = await runtime!.store.listHarnessInstances();
        expect(rows.map(({ driverKind }) => driverKind)).toEqual(["claude"]);
        return rows;
      },
      { timeout: 5_000, interval: 25 },
    );
    expect(seeded.map(({ driverKind }) => driverKind)).toEqual(["claude"]);
    const claudeHarness = seeded.find((harness) => harness.driverKind === "claude");
    if (!claudeHarness) throw new Error("Built-in AI engines are missing");
    const refused = await testRpcRequest(
      origin,
      "commands.dispatch",
      {
        driverKind: "codex",
        environmentId,
        idempotencyKey: "placement-codex-profile-refused",
        name: "Codex",
        sourceId: "openai",
        stateKind: "ambient",
        type: "harness.create",
      },
      { headers: authorization(accessToken) },
    );
    expect(refused.status).toBe(409);
    const codexHarness = await runtime.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("codex"),
      environmentId: EnvironmentIdSchema.parse(environmentId),
      name: "Codex",
      sourceId: "openai",
      stateKind: "ambient",
    });

    await waitForCondition(async () => {
      const candidate = await testResourceData(origin, "harness-catalog", {
        headers: authorization(accessToken),
      });
      // The Codex account may have one too: the Host asks for it as well when it lists the
      // accounts of a Runner that just connected only after this one was added.
      return candidate.environments.some(
        (environment: { harnessCatalogs: { harnessInstanceId: string }[]; id: string }) =>
          environment.id === environmentId &&
          environment.harnessCatalogs.some(
            ({ harnessInstanceId }) => harnessInstanceId === claudeHarness.id,
          ),
      );
    });
    const bootstrap = await testResourceData(origin, "harness-catalog", {
      headers: authorization(accessToken),
    });
    expect(bootstrap.environments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connected: true,
          harnessDrivers: [
            {
              driverKind: "codex",
              readiness: "unavailable",
              reason: "Codex is not signed in",
            },
            {
              accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
              driverKind: "claude",
              note: "Checked when work starts",
              readiness: "runtime-check",
              sources: [anthropicSource],
            },
          ],
          id: environmentId,
        }),
      ]),
    );

    const selfHostedAuthentication = await testRpcRequest(
      origin,
      "commands.dispatch",
      {
        environmentId,
        harnessInstanceId: codexHarness.id,
        idempotencyKey: "self-hosted-unavailable-authentication",
        methodId: "codex-subscription",
        type: "harness.authentication.begin",
      },
      { headers: authorization(accessToken) },
    );
    expect(selfHostedAuthentication.status).toBe(409);

    const unavailableResponse = await testRpcRequest(
      origin,
      "commands.dispatch",
      {
        environmentId,
        idempotencyKey: "placement-codex-unavailable",
        title: "Must not be created",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { harnessInstanceId: codexHarness.id, modelSelection: testModelSelection },
      },
      { headers: authorization(accessToken) },
    );
    expect(unavailableResponse.status).toBe(409);
    await expect(unavailableResponse.json()).resolves.toMatchObject({
      error: { message: expect.stringContaining("AI engine") },
    });

    const selectedBrowserId = createBrowserSessionId();
    await runtime.store.createBrowserSession({
      id: selectedBrowserId,
      origin: "agent",
      placementKey: `runner:${runnerId}:browser`,
      profileId: null,
      runnerId,
      runtimeId: "browser",
      ownerId,
    });
    const hiddenBrowserId = createBrowserSessionId();
    const createBody = {
      environmentId,
      execution: {
        harnessInstanceId: claudeHarness.id,
        modelSelection: { modelId: "sonnet", options: {}, providerId: "anthropic" },
      },
      title: "Pinned to Claude on Main",
    };
    const page = (sessionId: string) => ({
      sessionId,
      tabId: "page-chosen",
      title: "Chosen page",
      type: "browser-page" as const,
      url: "https://shop.example/cart?item=42",
    });
    // One a phone shows by itself is in no browser here: it is told, and credits nothing.
    const onPhone = { ...page(noBrowserSessionId), tabId: "page-on-phone" };
    const threadId = createId("thread");
    const startCommand = (sessionId: string) => ({
      ...createBody,
      type: "thread.start" as const,
      threadId,
      idempotencyKey: "placement-claude",
      content: [page(sessionId), onPhone, { text: "Compare with this", type: "text" as const }],
    });
    // A page names only a browser its sender can see; otherwise the whole start rolls back.
    const hiddenPage = await testRpcRequest(
      origin,
      "commands.dispatch",
      startCommand(hiddenBrowserId),
      { headers: authorization(accessToken) },
    );
    expect(hiddenPage.status).toBe(403);
    await expect(hiddenPage.json()).resolves.toMatchObject({
      error: { message: expect.stringContaining("which you can no longer see") },
    });
    expect(await runtime.store.hasAcceptedThreadInput(ownerId, "placement-claude")).toBe(false);
    const created = await testRpcData(
      origin,
      "commands.dispatch",
      startCommand(selectedBrowserId),
      { headers: authorization(accessToken) },
    );
    if (created.type !== "thread.start") throw new Error("Thread command mismatch.");
    expect(created).toMatchObject({
      thread: { id: threadId, environmentId, harnessInstanceId: claudeHarness.id },
      wasDuplicate: false,
    });
    expect(created.message.content.slice(0, 2)).toEqual([page(selectedBrowserId), onPhone]);
    const associated = await testRpcData(
      origin,
      "thread.browserUsage.get",
      {
        threadId: created.thread.id,
        runIds: [],
      },
      { headers: authorization(accessToken) },
    );
    // The first message credits the new conversation with that exact page and
    // what it showed, keeping only the page's site.
    expect(associated.uses).toEqual([
      expect.objectContaining({
        sessionId: selectedBrowserId,
        threadId: created.thread.id,
        runId: null,
        tabId: null,
      }),
      expect.objectContaining({
        sessionId: selectedBrowserId,
        threadId: created.thread.id,
        runId: null,
        tabId: "page-chosen",
        pageTitle: "Chosen page",
        pageSite: "https://shop.example",
      }),
    ]);

    realtimeSocket = await openWebSocket(`ws://127.0.0.1:${hostPort}/v1/realtime`, accessToken);
    const { connected, disconnected } = observeRunnerDisconnect(
      realtimeSocket,
      environmentId,
      origin,
    );
    await connected;
    runnerSocket.close();
    await disconnected;
    const exactRetry = await testRpcRequest(
      origin,
      "commands.dispatch",
      startCommand(selectedBrowserId),
      { headers: authorization(accessToken) },
    );
    expect(exactRetry.status).toBe(200);
    await expect(exactRetry.json()).resolves.toMatchObject({
      data: { thread: { id: created.thread.id }, wasDuplicate: true },
      ok: true,
    });
    const artifactDirectory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
    if (artifactDirectory) {
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(artifactDirectory, { recursive: true });
      await writeFile(
        join(artifactDirectory, "browser-first-send-association.json"),
        JSON.stringify(
          {
            hiddenPageStatus: hiddenPage.status,
            hiddenPageSentNoMessage: true,
            selectedBrowserId,
            hiddenBrowserId,
            firstMessageContent: created.message.content,
            exactReplayAfterRunnerDisconnectStatus: exactRetry.status,
            conversation: associated,
          },
          null,
          2,
        ),
      );
    }
    stopCatalogResponder();
  });

  it("keeps a removed existing-CLI profile removed across the next Runner connect", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-ambient-removal-integration-"));
    const hostPort = await freePort();
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();
    const origin = `http://127.0.0.1:${hostPort}`;
    await initializeOwnerSession(origin);

    const environmentId = hostingEnvironmentId;
    const runnerConnection = await openRunnerSocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners`,
    );
    runnerSocket = runnerConnection.socket;
    const stopCatalogResponder = respondToHarnessInspections(runnerSocket, readyCodexCatalog);
    const stopAuthenticationResponder = respondToHarnessAuthentication(runnerSocket);
    await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId: `rbt_${randomUUID()}`,
        capabilities: ["filesystem"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        name: "Laptop",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "integration",
        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      runnerConnection.challenge,
    );
    await waitForCondition(async () => {
      const seeded = await runtime?.store.listHarnessInstances({
        environmentIds: [environmentId],
      });
      return (seeded?.length ?? 0) === 1;
    });
    const [seeded] = await runtime.store.listHarnessInstances({ environmentIds: [environmentId] });
    if (!seeded) throw new Error("The default AI engine profile was not seeded");
    // Attaching a computer seeds its existing CLI. The Opensteer record is
    // removable even though the machine's own provider files are never touched.
    expect(seeded).toMatchObject({ driverKind: "codex", stateKind: "ambient" });

    const removed = await testRpcRequest(
      origin,
      "commands.dispatch",
      {
        environmentId,
        harnessInstanceId: seeded.id,
        idempotencyKey: "ambient-removal",
        type: "harness.delete",
      },
      { headers: authorization(accessToken) },
    );
    expect(removed.status).toBe(200);
    expect(await runtime.store.listHarnessInstances({ environmentIds: [environmentId] })).toEqual(
      [],
    );

    // The next connect runs the same seeding pass. The tombstone is the durable
    // record of the removal, so the profile must not come back.
    await ensureDefaultHarnesses(runtime.store, environmentId, {
      harnessDrivers: [
        {
          driverKind: "codex",
          readiness: "configured",
          sources: [{ sourceId: "openai", stateKinds: ["ambient", "isolated"] }],
        },
      ],
    });
    expect(await runtime.store.listHarnessInstances({ environmentIds: [environmentId] })).toEqual(
      [],
    );
    stopAuthenticationResponder();
    stopCatalogResponder();
  });

  it.each([
    "once the account is signed in to again",
    "when its reset is dated before the Run it stopped",
    "when its account's reading names a reset that has passed",
  ])("goes on with a task its AI account's limit stopped %s", async (reason) => {
    const signsIn = reason === "once the account is signed in to again";
    const byReading = reason === "when its account's reading names a reset that has passed";
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-limit-sign-in-integration-"));
    const hostPort = await freePort();
    const origin = `http://127.0.0.1:${hostPort}`;
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await runtime.listen();
    await initializeOwnerSession(origin);
    const environmentId = hostingEnvironmentId;
    const runnerConnection = await openRunnerSocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners`,
    );
    runnerSocket = runnerConnection.socket;
    await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId: `rbt_${randomUUID()}`,
        capabilities: ["filesystem"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        name: "Limited runner",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "integration",
        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      runnerConnection.challenge,
    );
    const methodId = "device-code";
    const stopCatalogResponder = respondToHarnessInspections(runnerSocket, (harness) => ({
      ...readyCodexCatalog(harness),
      setupMethods: [{ kind: "device-code" as const, label: "Sign in", methodId }],
    }));
    const stopAuthenticationResponder = respondToHarnessAuthentication(runnerSocket, {
      status: "ready",
    });
    try {
      const ownerId = await administratorId(runtime.store);
      await vi.waitFor(() => personalSettings(runtime!.store.database), {
        timeout: 5_000,
        interval: 25,
      });
      const harness = await seededHarness(runtime.store, environmentId);
      await waitForCondition(
        async () =>
          (await runtime?.store.getHarnessCatalog(environmentId, harness.id))?.status === "ready",
      );
      const { thread } = await runtime.store.createThread({
        createdBy: ownerId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: "limit-sign-in-thread",
        modelSelection: testModelSelection,
        title: "Stopped on a limit",
      });
      if (!signsIn)
        await runtime.store.notificationState.setUsageLimitRecoveryPolicy({
          userId: ownerId,
          policy: { autoResume: true },
        });
      const firstExecution = waitForRunnerExecution(runnerSocket);
      const { run } = await runtime.store.enqueueThreadInput({
        content: [{ text: "Build it", type: "text" }],
        idempotencyKey: "limit-sign-in-turn",
        policy: "queue",
        requestedBy: ownerId,
        source: { kind: "human" },
        threadId: thread.id,
      });
      const resetAt = new Date(Date.now() + (signsIn ? 98 : -3) * 3_600_000).toISOString();
      const dispatched = await firstExecution;
      const repairedExecution = signsIn ? undefined : waitForRunnerExecution(runnerSocket);
      answerRun(runnerSocket, dispatched, {
        code: harnessUsageLimitFailureCode,
        message: "Individual quota reached.",
        retryable: false,
        status: "failed",
        ...(byReading ? {} : { usageLimitResetAt: resetAt }),
      });
      if (repairedExecution) {
        const failEnded = (execution: Awaited<typeof repairedExecution>) =>
          answerRun(runnerSocket!, execution, {
            code: harnessUsageLimitFailureCode,
            message: "Individual quota reached.",
            retryable: false,
            status: "failed",
            ...(byReading ? {} : { usageLimitResetAt: new Date().toISOString() }),
          });
        const runs = () =>
          runtime!.store.database
            .selectFrom("runs")
            .select("status")
            .where("threadId", "=", thread.id)
            .orderBy("runOrdinal")
            .execute();
        /** Dispatched, failed, reset and told of it, a minute apart, for the Run at `index`. */
        const read = async (index: number) => {
          await waitForCondition(async () => (await runs())[index]?.status === "failed");
          if (!byReading) return;
          const { database } = runtime!.store;
          const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
          const { id } = await database
            .selectFrom("runs")
            .select("id")
            .where("threadId", "=", thread.id)
            .orderBy("runOrdinal", "desc")
            .limit(1)
            .executeTakeFirstOrThrow();
          await database
            .updateTable("runs")
            .set({ createdAt: ago(3), completedAt: ago(2) })
            .where("id", "=", id)
            .execute();
          await database
            .updateTable("runAttempts")
            .set({ dispatchedAt: ago(3) })
            .where("runId", "=", id)
            .execute();
          await backfillUsageLimitResetAt(database, {
            environmentId,
            harnessInstanceId: harness.id,
            usage: {
              limitReached: false,
              observedAt: ago(1.5).toISOString(),
              windows: [{ label: "5h", resetsAt: ago(1).toISOString(), usedPercent: 100 }],
            },
          });
        };
        await read(0);
        const repaired = await repairedExecution;
        expect(repaired.command.context.threadId).toBe(thread.id);
        expect(repaired.command.context.runId).not.toBe(run!.id);
        const secondRepeat = waitForRunnerExecution(runnerSocket);
        failEnded(repaired);
        await read(1);
        failEnded(await secondRepeat);
        await read(2);
        const threeFailed = Array.from({ length: 3 }, () => ({ status: "failed" }));
        // The Home's next start goes by what is recorded of the Runs.
        stopAuthenticationResponder();
        stopCatalogResponder();
        runnerSocket.close();
        await runtime.close();
        runtime = await createHostRuntime(
          testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
        );
        await runtime.listen();
        expect(await runs()).toEqual(threeFailed);
        await endUsageLimitsAtSignIn(runtime.store.database, harness.id);
        await waitForCondition(async () => (await runs()).length === 4);
        return;
      }
      const limitReset = async () =>
        (
          await runtime!.store.database
            .selectFrom("threads")
            .select("usageLimitResetAt")
            .where("id", "=", thread.id)
            .executeTakeFirstOrThrow()
        ).usageLimitResetAt?.toISOString();
      await waitForCondition(async () => (await limitReset()) === resetAt);
      await runtime.store.setThreadLimitRecovery({
        autoResume: true,
        idempotencyKey: "limit-sign-in-schedule",
        requestedBy: ownerId,
        resetAt,
        runId: run!.id,
        threadId: thread.id,
      });

      const nextExecution = waitForRunnerExecution(runnerSocket);
      const signIn = await testRpcData(
        origin,
        "commands.dispatch",
        {
          environmentId,
          harnessInstanceId: harness.id,
          idempotencyKey: "limit-sign-in",
          methodId,
          type: "harness.authentication.begin",
        },
        { headers: authorization(accessToken) },
      );
      expect(signIn).toMatchObject({ authentication: { status: "ready" } });
      const { command } = await nextExecution;
      expect(command.context.threadId).toBe(thread.id);
      expect(command.context.runId).not.toBe(run!.id);
    } finally {
      stopAuthenticationResponder();
      stopCatalogResponder();
    }
  });

  it("projects and broadcasts a non-retryable Runner dispatch rejection, and the task goes on", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-rejection-integration-"));
    const hostPort = await freePort();
    const bootId = `rbt_${randomUUID()}`;
    const committed = new EventEmitter();
    let snapshot: RunnerReadinessSnapshot | undefined;
    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
      {
        onRunnerCatalogsCommitted: (identity, environmentId, catalogs) => {
          snapshot = {
            bootId: identity.bootId,
            connectionId: identity.connectionId,
            currentConnectionId: identity.connectionId,
            environmentId,
            connected: true,
            catalogs,
          };
          committed.emit("update");
        },
      },
    );
    await runtime.listen();
    await initializeOwnerSession(`http://127.0.0.1:${hostPort}`);

    const runnerId = createId("runner");
    const environmentId = hostingEnvironmentId;
    const runnerConnection = await openRunnerSocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners`,
    );
    runnerSocket = runnerConnection.socket;
    await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId,
        capabilities: ["filesystem"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        name: "Rejecting runner",
        runnerId,
        runnerKind: "main",
        runtimeVersion: "integration",

        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      runnerConnection.challenge,
    );
    // Enrollment has completed, but publication is deliberately held until the wait is installed.
    const publication = gate({ label: "rejection catalog publication", deadlineMs: 5_000 });
    const stopCatalogResponder = respondToHarnessInspections(
      runnerSocket,
      readyCodexCatalog,
      publication.enter,
    );

    try {
      const ownerId = await administratorId(runtime.store);
      await vi.waitFor(() => personalSettings(runtime!.store.database), {
        timeout: 5_000,
        interval: 25,
      });

      await publication.entered;
      const harnesses = await runtime.store.listHarnessInstances({
        environmentIds: [environmentId],
      });
      expect(harnesses.length).toBeGreaterThan(0);
      const ready = runnerReady({
        bootId,
        environmentId,
        harnessInstanceIds: harnesses.map((harness) => harness.id),
        deadlineMs: 5_000,
        read: () => {
          if (runnerConnection.socket.readyState !== WebSocket.OPEN)
            throw new Error(`Runner boot ${bootId} disconnected before readiness`);
          return snapshot;
        },
        subscribe: (notify) => {
          const socket = runnerConnection.socket;
          const disconnected = () => {
            if (snapshot)
              snapshot = { ...snapshot, connected: false, currentConnectionId: undefined };
            notify();
          };
          socket.on("close", disconnected);
          committed.on("update", notify);
          return () => {
            socket.off("close", disconnected);
            committed.off("update", notify);
          };
        },
      });
      try {
        await publication.entered;
        expect(snapshot?.catalogs.some((catalog) => catalog.status === "ready") ?? false).toBe(
          false,
        );
        publication.release();
        await ready.promise;
      } finally {
        publication.abort();
        ready.dispose();
      }
      const harness = await seededHarness(runtime.store, environmentId);
      const { thread } = await runtime.store.createThread({
        createdBy: ownerId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: "rejection-runtime-thread",
        modelSelection: testModelSelection,
        title: "Reject this dispatch",
      });

      realtimeSocket = await openWebSocket(`ws://127.0.0.1:${hostPort}/v1/realtime`, accessToken);
      await attachThreadSocket(realtimeSocket, thread.id);
      const terminalItem = waitForRunItem(realtimeSocket, "failed");
      const commandPromise = waitForRunnerExecution(runnerSocket);
      const turn = await runtime.store.enqueueThreadInput({
        content: [{ text: "This must fail durably", type: "text" }],
        idempotencyKey: "rejection-runtime-turn",
        policy: "queue",
        requestedBy: ownerId,
        source: { kind: "human" },
        threadId: thread.id,
      });
      if (!turn.command || !turn.run) throw new Error("Queued input did not schedule a Run");
      const admittedCommand = turn.command;
      const admittedRun = turn.run;
      const dispatched = await commandPromise;
      const command = dispatched.command;
      const privateProviderError = "provider-token-must-not-be-persisted";
      runnerSocket.send(
        JSON.stringify({
          ...runnerFence(dispatched),
          commandId: command.commandId,
          correlationId: command.correlationId,
          error: {
            code: "internal",
            message: privateProviderError,
            retryable: false,
          },
          type: "runner.command-rejected",
        }),
      );

      await expect(terminalItem).resolves.toMatchObject({
        runId: admittedRun.id,
        view: { status: "failed" },
      });
      await waitForCondition(async () => {
        const row = await runtime?.store.database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", admittedRun.id)
          .executeTakeFirst();
        return row?.status === "failed";
      });
      await expect(
        runtime.store.database
          .selectFrom("commands")
          .select(["lastError", "status"])
          .where("id", "=", admittedCommand.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toMatchObject({
        lastError: { code: "dispatch_failed", status: "failed" },
        status: "failed",
      });
      await expect(
        runtime.store.database
          .selectFrom("threads")
          .select("status")
          .where("id", "=", thread.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "failed" });
      const persisted = await runtime.store.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("id", "=", admittedRun.id)
        .executeTakeFirstOrThrow();
      expect(persisted).toMatchObject({
        status: "failed",
        failure: {
          code: "dispatch_failed",
          message: "The AI engine could not be started.",
          retryable: false,
          status: "failed",
        },
      });
      expect(JSON.stringify(persisted)).not.toContain(privateProviderError);

      // The next message reaches the Runner with no manual step, though the database first refuses
      // the Host between binding the Run and sending it. It is sent once, alone.
      const sent: string[] = [];
      runnerSocket.on("message", (frame) => {
        const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
        if (message.type === "host.command" && message.command.type === "run.execute")
          sent.push(message.command.context.runId);
      });
      const outage = vi
        .spyOn(runtime.store, "loadRunThreadState")
        .mockRejectedValueOnce(
          Object.assign(new Error("the database system is shutting down"), { code: "57P03" }),
        );
      const nextExecution = waitForRunnerExecution(runnerSocket);
      const answered = waitForRunItem(realtimeSocket, "completed");
      const next = await runtime.store.enqueueThreadInput({
        content: [{ text: "Try again", type: "text" }],
        idempotencyKey: "rejection-runtime-next",
        policy: "queue",
        requestedBy: ownerId,
        source: { kind: "human" },
        threadId: thread.id,
      });
      const execution = await nextExecution;
      expect(outage).toHaveBeenCalledTimes(2);
      expect(execution.command.inputs.map(({ messageId }) => messageId)).toEqual([next.message.id]);
      answerRun(runnerSocket, execution);
      await expect(answered).resolves.toMatchObject({ runId: next.run!.id });
      expect(sent).toEqual([next.run!.id]);
    } finally {
      publication.abort();
      stopCatalogResponder();
    }
  });

  it("keeps an active Run through its Runner's disconnect until its lease runs out", async () => {
    const clock = new ManualClock();
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-disconnect-integration-"));
    const hostPort = await freePort();
    runtime = await createHostRuntime(
      {
        ...testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
        executionLeaseMs: 10_000,
      },
      { executionClock: clock },
    );
    await runtime.listen();
    await initializeOwnerSession(`http://127.0.0.1:${hostPort}`);

    const runnerId = createId("runner");
    const environmentId = hostingEnvironmentId;
    const runnerBootId = `rbt_${randomUUID()}`;
    const runnerConnection = await openRunnerSocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners`,
    );
    runnerSocket = runnerConnection.socket;
    await enrollRunnerSocket(
      runnerSocket,
      agentsRunnerDescriptor({
        bootId: runnerBootId,
        capabilities: ["filesystem"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        name: "Disconnecting runner",
        runnerId,
        runnerKind: "main",
        runtimeVersion: "integration",

        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      runnerToken,
      runnerConnection.challenge,
    );
    const stopCatalogResponder = respondToHarnessInspections(runnerSocket, readyCodexCatalog);

    const ownerId = await administratorId(runtime.store);
    await vi.waitFor(() => personalSettings(runtime!.store.database), {
      timeout: 5_000,
      interval: 25,
    });

    const harness = await seededHarness(runtime.store, environmentId);
    const { thread } = await runtime.store.createThread({
      createdBy: ownerId,
      environmentId,
      harnessInstanceId: harness.id,
      idempotencyKey: "disconnect-runtime-thread",
      modelSelection: testModelSelection,
      title: "Disconnect me",
    });
    const commandPromise = waitForRunnerExecution(runnerSocket);
    const turn = await runtime.store.enqueueThreadInput({
      content: [{ text: "Keep running until disconnected", type: "text" }],
      idempotencyKey: "disconnect-runtime-turn",
      policy: "queue",
      requestedBy: ownerId,
      source: { kind: "human" },
      threadId: thread.id,
    });
    if (!turn.command || !turn.run) throw new Error("Queued input did not schedule a Run");
    const admittedCommand = turn.command;
    const admittedRun = turn.run;
    const dispatched = await commandPromise;
    const command = dispatched.command;
    runnerSocket.send(
      JSON.stringify({
        ...runnerFence(dispatched),
        commandId: command.commandId,
        correlationId: command.correlationId,
        type: "runner.command-accepted",
      }),
    );
    runnerSocket.send(
      JSON.stringify({
        ...runnerFence(dispatched),
        event: {
          bindingGeneration: command.context.bindingGeneration,
          data: { status: "running" },
          emittedAt: new Date().toISOString(),
          environmentId,
          ordinal: 0,
          runId: command.context.runId,
          threadId: command.context.threadId,
          type: "run.started",
        },
        type: "runner.event",
      }),
    );
    await waitForCondition(async () => {
      const row = await runtime?.store.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", admittedRun.id)
        .executeTakeFirst();
      return row?.status === "running";
    });

    const disconnectRecovery = vi.spyOn(runtime.store, "failActiveRunsForRunnerDisconnect");
    stopCatalogResponder();
    realtimeSocket = await openWebSocket(`ws://127.0.0.1:${hostPort}/v1/realtime`, accessToken);
    const { connected, disconnected } = observeRunnerDisconnect(
      realtimeSocket,
      environmentId,
      `http://127.0.0.1:${hostPort}`,
    );
    await connected;
    runnerSocket.terminate();
    await disconnected;
    const runStatus = async () =>
      (
        await runtime?.store.database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", admittedRun.id)
          .executeTakeFirst()
      )?.status;
    // A lost connection costs the Run nothing while its lease lasts.
    const expiry = await executionLeaseExpiresAt(runtime, admittedRun.id);
    const disconnectedAt = clock.now();
    const priorPasses = await runtime.settleExecutionLeases();
    await advanceExecutionClock(clock, runtime, 2_000);
    const preExpiryPasses = await runtime.settleExecutionLeases();
    expect(preExpiryPasses).toBe(priorPasses);
    expect(clock.now() - disconnectedAt).toBeGreaterThanOrEqual(2_000);
    expect(clock.now()).toBeLessThan(expiry.getTime());
    expect(await runStatus()).toBe("running");
    expect(disconnectRecovery).not.toHaveBeenCalled();
    const preExpiry = {
      domainNow: clock.now(),
      status: await runStatus(),
      completedPasses: preExpiryPasses,
      disconnectRecoveryCalls: disconnectRecovery.mock.calls.length,
    };
    await advanceExecutionClock(clock, runtime, expiry.getTime() - clock.now());
    expect(await runtime.settleExecutionLeases()).toBe(preExpiryPasses);
    await advanceExecutionClock(clock, runtime, 1);
    expect(await runtime.settleExecutionLeases()).toBeGreaterThan(preExpiryPasses);
    await waitForCondition(async () => (await runStatus()) === "queued", 30_000);
    const evidence = await mkdtemp(join(tmpdir(), "opensteer-disconnect-clock-"));
    await writeFile(
      join(evidence, "lease.json"),
      JSON.stringify(
        {
          disconnectedAt,
          expiry,
          preExpiry,
          afterExpiry: {
            domainNow: clock.now(),
            status: await runStatus(),
            completedPasses: await runtime.settleExecutionLeases(),
          },
        },
        null,
        2,
      ) + "\n",
    );
    console.info(`Disconnect lease clock evidence: ${evidence}`);
    // The Run goes on once its computer is back. Nobody knows what it had done, and its agent reads
    // that first, with the message.
    const { database } = runtime.store;
    const commands = await database
      .selectFrom("commands")
      .select(["id", "status"])
      .where("runId", "=", admittedRun.id)
      .where("type", "=", "run.execute")
      .orderBy("createdAt")
      .execute();
    expect(commands).toEqual([
      { id: admittedCommand.id, status: "succeeded" },
      { id: expect.any(String), status: "pending" },
    ]);
    expect(
      await database
        .selectFrom("runAttempts")
        .select(["outcome", "reason"])
        .where("runId", "=", admittedRun.id)
        .orderBy("ordinal")
        .execute(),
    ).toEqual([
      { outcome: "interrupted", reason: "initial" },
      { outcome: null, reason: "recovery" },
    ]);
    const [note] = await database
      .selectFrom("messages")
      .select("content")
      .where("runId", "=", admittedRun.id)
      .where("kind", "=", "continuation")
      .execute();
    expect(JSON.stringify(note?.content)).toMatch(
      /turn was cut off.*Keep running until disconnected/u,
    );
  }, 60_000);

  it("cancels a Browser Request whose session a Host restart ended, and keeps its Run", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-restart-integration-"));
    const hostPort = await freePort();
    const hostInstance = await loadOrCreateHostInstance(dataDirectory);
    const seedDatabase = ofNoCompany(
      createDatabase({
        connectionString: databaseUrl ?? "postgres://unconfigured",
      }),
    );
    const seedStore = new OpensteerStore(seedDatabase);
    const ownerId = await seedStore.createUser("Alex");
    await seedStore.ensureDeployment({
      canonicalOrigin: `http://127.0.0.1:${hostPort}`,
      deploymentId: createId("deployment"),
      hostInstanceId: hostInstance.hostInstanceId,
      deploymentShape: {
        kind: "personal" as const,
      },
    });
    const runnerId = createId("runner");
    const environmentId = hostingEnvironmentId;
    const seedKeys = generateKeyPairSync("ed25519");
    const seedEnrollmentTokenHash = hashRunnerEnrollmentToken("restart-runner-enrollment-token");
    await seedStore.createRunnerEnrollment({
      allowedModules: ["agents"],
      createdBy: ownerId,
      expiresAt: new Date(Date.now() + 60_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey: "restart-runner-enrollment",
      mainEnrollmentPurpose: "initial",
      name: "Restart runner",
      requestFingerprint: "sha256:restart-runner-enrollment",
      runnerKind: "main",
      tokenHash: seedEnrollmentTokenHash,
    });
    await seedStore.enrollRunnerConnection({
      descriptor: agentsRunnerDescriptor({
        bootId: `rbt_${randomUUID()}`,
        capabilities: ["filesystem"],
        environmentIds: [environmentId],
        harnessDrivers: [
          {
            accessModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            driverKind: "codex",
            readiness: "configured",
            sources: [openAiSource],
          },
        ],
        name: "Restarted runner",
        runnerId,
        runnerKind: "main",
        runtimeVersion: "integration",

        workspaceBackings: ["local-directory"],
        localStorage: null,
      }),
      enrollmentTokenHash: seedEnrollmentTokenHash,
      publicKeyFingerprint: runnerPublicKeyFingerprint(seedKeys.publicKey),
      publicKeyPem: canonicalRunnerPublicKeyPem(seedKeys.publicKey),
    });
    await initializePersonalState(seedStore.database, {
      environmentId,
      agentHome: join(dataDirectory, "home"),
    });
    const harness = await seedStore.createHarnessInstance({
      config: { model: "test" },
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Native",
      sourceId: "native",
      stateKind: "isolated",
    });
    const { thread } = await seedStore.createThread({
      createdBy: ownerId,
      environmentId,
      harnessInstanceId: harness.id,
      idempotencyKey: "restart-runtime-thread",
      modelSelection: testModelSelection,
      title: "Recover me",
    });
    const turn = await seedStore.enqueueThreadInput({
      content: [{ text: "The Host will restart after claiming this", type: "text" }],
      idempotencyKey: "restart-runtime-turn",
      policy: "queue",
      requestedBy: ownerId,
      source: { kind: "human" },
      threadId: thread.id,
    });
    if (!turn.command || !turn.run) throw new Error("Queued input did not schedule a Run");
    const admittedCommand = turn.command;
    const admittedRun = turn.run;
    await seedStore.claimCommand(admittedCommand.id, "old-host");
    // A Run its Runner was executing: bound, leased well past the restart.
    await seedStore.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 10 * 60_000),
      continuationIdentity: {
        continuationKey: "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo",
        driverKind: harness.driverKind,
      },
      harnessInstanceId: harness.id,
      leaseTokenHash: "restart-runtime-lease",

      runnerBootId: "restart-runtime-boot",
      runnerId,
      runId: admittedRun.id,
      threadId: thread.id,
    });
    await seedDatabase
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", admittedRun.id)
      .executeTakeFirstOrThrow();
    const browserSessionId = createBrowserSessionId();
    await seedStore.createBrowserSession({
      id: browserSessionId,
      origin: "agent",
      placementKey: `runner:${runnerId}:restart-runtime`,
      profileId: null,
      runnerId,
      runtimeId: "restart-runtime",
      ownerId,
    });
    await seedStore.transitionBrowserSession({
      from: ["starting"],
      sessionId: browserSessionId,
      state: "ready",
    });
    const { thread: idleThread } = await seedStore.createThread({
      createdBy: ownerId,
      environmentId,
      harnessInstanceId: thread.harnessInstanceId,
      idempotencyKey: "stranded-thread-state",
      modelSelection: testModelSelection,
      title: "Stranded projection",
    });
    await seedDatabase.destroy();

    runtime = await createHostRuntime(
      testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9")),
    );
    await expect(runtime.store.getThreadForOwner(idleThread.id, ownerId)).resolves.toMatchObject({
      pendingRequests: 0,
    });
    const cut = await (
      await import("@opensteer/database")
    ).readPersonalDetailSnapshot(runtime.store.database, {
      viewerId: ownerId,
      scope: { kind: "thread", threadId: idleThread.id },
    });
    expect(cut).toMatchObject({
      kind: "snapshot",
      snapshot: { thread: { status: "idle", pendingRequestCount: 0, title: idleThread.title } },
    });
    await expect(
      runtime.store.database
        .selectFrom("browserSessions")
        .select("state")
        .where("id", "=", browserSessionId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "failed" });
    // The browser session is gone with the Host that held it, but the Run is
    // not: it keeps its lease and continues when its Runner reattaches.
    await expect(
      runtime.store.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", admittedRun.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "running" });
  });

  it("opens a browser module stream beside the primary connection, once per ticket", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-runner-browser-module-"));
    const hostPort = await freePort();
    const config = testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9"));
    runtime = await createHostRuntime(config);
    await runtime.listen();
    const origin = config.canonicalOrigin.origin;
    await initializeOwnerSession(origin);

    accountCaller = await attachHostingComputer(runtime, config, ownerSessionHeaders!, true);
    const enrollment = await testRpcData(
      origin,
      "commands.dispatch",
      {
        allowedModules: ["browser"],
        idempotencyKey: "enroll-browser-computer",
        name: "Browser computer",
        type: "runner.enrollment.createLocal",
      },
      { headers: authorization(accessToken) },
    );
    if (enrollment.type !== "runner.enrollment.createLocal") {
      throw new Error("Runner enrollment command mismatch.");
    }

    const runnerId = createId("runner");
    const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const primary = await openRunnerSocket(`ws://127.0.0.1:${hostPort}/internal/v1/runners`);
    runnerSocket = primary.socket;
    // A browser-only computer advertises no work location, so it never invents
    // an environment it could not execute in.
    const descriptor = RunnerDescriptorSchema.parse({
      bootId,
      capabilities: [],
      modules: { browser: { wireVersion: 2, runtimeId: "relay-browser" } },
      name: "Browser computer",
      runnerId,
      runnerKind: "local",
      runtimeVersion: "integration",
    });
    const runnerKeys = await enrollRunnerSocket(
      primary.socket,
      descriptor,
      enrollment.token,
      primary.challenge,
    );

    const ticketed = waitForMessage(
      primary.socket,
      (message) => message.type === "host.auxiliary.ticket",
    );
    primary.socket.send(
      JSON.stringify({
        ...runnerKeys.fence,
        module: "browser",
        requestId: "browser-stream-1",
        type: "runner.auxiliary.ticket-request",
      }),
    );
    const issued = (await ticketed) as unknown as { readonly ticket: string };

    const auxiliary = await openAuxiliarySocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners/auxiliary/browser`,
    );
    auxiliarySocket = auxiliary.socket;
    const welcomed = waitForMessage(
      auxiliary.socket,
      (message) => message.type === "host.auxiliary.welcome",
    );
    auxiliary.socket.send(
      JSON.stringify({
        bootId,
        challengeId: auxiliary.challenge.challengeId,
        module: "browser",
        runnerId,
        signature: createRunnerAuxiliarySignature(runnerKeys.privateKey, {
          bootId,
          challenge: auxiliary.challenge,
          module: "browser",
          runnerId,
          ticket: issued.ticket,
        }),
        ticket: issued.ticket,
        type: "runner.auxiliary.authenticate",
      }),
    );
    const welcome = RunnerAuxiliaryWelcomeSchema.parse(await welcomed);
    // The stream repeats the primary connection's fence, so a frame on it can
    // never be replayed onto a later boot of the same computer.
    expect(welcome).toMatchObject({
      ...runnerKeys.fence,
      module: "browser",
    });
    expect(welcome.browserAttachPublicKeys).toEqual([
      expect.objectContaining({ keyId: "host-v1" }),
    ]);

    // The ticket is one-use: a second stream presenting it is refused before it
    // carries anything.
    const replay = await openAuxiliarySocket(
      `ws://127.0.0.1:${hostPort}/internal/v1/runners/auxiliary/browser`,
    );
    const rejected = waitForMessage(
      replay.socket,
      (message) => message.type === "host.auxiliary.rejected",
    );
    replay.socket.send(
      JSON.stringify({
        bootId,
        challengeId: replay.challenge.challengeId,
        module: "browser",
        runnerId,
        signature: createRunnerAuxiliarySignature(runnerKeys.privateKey, {
          bootId,
          challenge: replay.challenge,
          module: "browser",
          runnerId,
          ticket: issued.ticket,
        }),
        ticket: issued.ticket,
        type: "runner.auxiliary.authenticate",
      }),
    );
    await expect(rejected).resolves.toMatchObject({
      error: { code: "forbidden", retryable: false },
    });
    await waitForClose(replay.socket);

    const inventory = await testRpcData(
      origin,
      "machines.list",
      {},
      { headers: authorization(accessToken) },
    );
    expect(inventory.machines).toContainEqual(
      expect.objectContaining({ id: runnerId, modules: { browser: expect.any(Object) } }),
    );

    // Revocation is the identity's, so it closes the primary connection and
    // every stream that was granted beside it.
    const primaryClosed = waitForClose(primary.socket);
    const auxiliaryClosed = waitForClose(auxiliary.socket);
    await testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "revoke-browser-computer",
        machineId: runnerId,
        type: "machine.revoke",
      },
      { headers: authorization(accessToken) },
    );
    expect(await primaryClosed).toMatchObject({ code: 4010 });
    await auxiliaryClosed;
    runnerSocket = undefined;
    auxiliarySocket = undefined;
  });

  it("stands a Personal Host up passwordlessly with its one owner and agent home", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-local-bootstrap-"));
    // The native filesystem authority rejects symlinked parents. macOS exposes
    // `tmpdir()` through `/var`, which is itself a symlink to `/private/var`, so
    // canonicalize the completed fixture path before handing it to the helper.
    dataDirectory = await realpath(dataDirectory);
    const hostPort = await freePort();
    const ownerEnvironmentId = createId("environment");
    const accountIssuer = new URL("https://accounts.opensteer.test");
    const accountSigningKeys = generateKeyPairSync("ed25519");
    const accountSigningKeyId = "personal-account-test-key";
    const accountJwk = await exportJWK(accountSigningKeys.publicKey);
    let activationExpectation: {
      readonly challengeId: string;
      readonly deploymentId: string;
      readonly hostCredential: string;
      readonly linkGeneration: string;
    } | null = null;
    const hostAuthorityPublications: {
      readonly authorization: string;
      readonly deploymentId: string;
      readonly method: string;
    }[] = [];
    // The browser grants whose website sign-in the Account says ended, and what the Home asked.
    const endedBrowserGrants = new Set<string>();
    const browserSessionQuestions: string[][] = [];
    let accountAnswersBrowserSessions = true;
    const personalAccountGrantFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(input.toString());
      if (url.href === `${accountIssuer.origin}/v1/host/browser-sessions`) {
        expect(init?.method).toBe("POST");
        const { grantIds } = HostBrowserSessionsRequestSchema.parse(JSON.parse(String(init?.body)));
        browserSessionQuestions.push([...grantIds]);
        if (!accountAnswersBrowserSessions) return new Response(null, { status: 503 });
        return Response.json({ ended: grantIds.filter((id) => endedBrowserGrants.has(id)) });
      }
      if (url.href === `${accountIssuer.origin}/v1/host/authority`) {
        const body: unknown = JSON.parse(String(init?.body));
        const deploymentId =
          PublishHostAuthorityRequestSchema.parse(body).authorityEnvelope.document.deploymentId;
        hostAuthorityPublications.push({
          authorization: String(
            (init?.headers as Record<string, string> | undefined)?.authorization,
          ),
          deploymentId,
          method: String(init?.method),
        });
        return Response.json({ deploymentId, published: true });
      }
      if (url.href === `${accountIssuer.origin}/api/auth/jwks`) {
        expect(init?.redirect).toBe("manual");
        return Response.json({
          keys: [
            {
              ...accountJwk,
              alg: "EdDSA",
              kid: accountSigningKeyId,
              use: "sig",
            },
          ],
        });
      }
      if (
        url.origin === accountIssuer.origin &&
        url.pathname === "/v1/host/personal-account-link/activate"
      ) {
        if (!activationExpectation) throw new Error("Unexpected Account-link activation");
        return Response.json({
          activated: true,
          deploymentId: activationExpectation.deploymentId,
          linkGeneration: activationExpectation.linkGeneration,
        });
      }
      if (url.href === `${accountIssuer.origin}/v1/host/owner-profile?understands=owner-email`) {
        expect(init?.method).toBe("GET");
        return Response.json({
          name: "Ada Lovelace",
          email: "ada@example.com",
          revision: 2,
          receipt: `${"a".repeat(24)}.${"b".repeat(24)}.${"c".repeat(24)}`,
        });
      }
      throw new Error(`Unexpected Personal Account request: ${url.href}`);
    });
    const baseConfig = testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9"));
    const config: HostConfig = {
      ...baseConfig,
      // A Personal Deployment is single-user and loopback-only: nobody lends it
      // a machine from outside its own network.
      identity: {
        initialOwnerEnrollment: undefined,
        localPasswordEnabled: false,
        localOwnerClaimToken: "personal-owner-claim".padEnd(32, "x"),
        oidcConfigPath: undefined,
        signupPolicy: "invite-only",
      },
      exposure: "loopback",
      personalAccountIssuer: accountIssuer,
      canonicalOrigin: new URL(`http://localhost:${hostPort}`),
      deploymentShape: { kind: "personal" },
      personal: { environmentId: ownerEnvironmentId, agentHome: join(dataDirectory, "home") },
    };
    runtime = await createHostRuntime(config, {
      accountDirectoryFetch: personalAccountGrantFetch,
      personalAccountGrantFetch,
      websiteSignIns: { intervalMs: 100, unconfirmedMs: 1_500 },
    });
    await runtime.listen();
    const origin = config.canonicalOrigin.origin;
    const bootstrapUrl = `http://127.0.0.1:${hostPort}/v1/local-bootstrap`;
    const localSupervisorHeaders = {
      authorization: `Bearer ${"personal-owner-claim".padEnd(32, "x")}`,
    };
    const deniedBootstrap = await fetch(bootstrapUrl);
    expect(deniedBootstrap.status).toBe(404);
    const wrongBootstrap = await fetch(bootstrapUrl, {
      headers: { authorization: `Bearer ${"wrong-owner-claim".padEnd(32, "x")}` },
    });
    expect(wrongBootstrap.status).toBe(403);
    const offered = await jsonFetch(bootstrapUrl, { headers: localSupervisorHeaders });
    expect(offered.runnerEnrollmentToken).toEqual(expect.any(String));
    expect(offered.setupUrl).toEqual(expect.any(String));
    // The Main Runner is the only computer a same-machine supervisor is owed
    // an enrollment for; any further token here is a pending computer that
    // nothing will ever redeem.
    expect(Object.keys(offered).sort()).toEqual(["runnerEnrollmentToken", "setupUrl"]);

    // Repeating the call reuses the same unconsumed Runner enrollment.
    await expect(
      jsonFetch(bootstrapUrl, { headers: localSupervisorHeaders }),
    ).resolves.toMatchObject({
      runnerEnrollmentToken: offered.runnerEnrollmentToken,
    });

    // A browser announcing another origin is refused.
    const foreignOrigin = await fetch(bootstrapUrl, {
      headers: { ...localSupervisorHeaders, origin: "http://evil.example" },
    });
    expect(foreignOrigin.status).toBe(403);

    // A Personal stack is a Host and the Main Runner on the same computer. That
    // Runner holds the local directories, so it has to be attached before any
    // Workspace can exist — including Main.
    const mainRunner = await connectPrimary(
      hostPort,
      RunnerDescriptorSchema.parse({
        runnerId: createId("runner"),
        bootId: `rbt_${randomUUID()}`,
        name: "Hosting computer",
        runnerKind: "main",
        runtimeVersion: "integration",
        capabilities: ["execution-plane-v2", "run-events-v2"],
        modules: {
          agents: {
            environmentIds: [ownerEnvironmentId],
            harnessDrivers: [],
          },
        },
      }),
      { token: offered.runnerEnrollmentToken },
    );
    runnerSocket = mainRunner.socket;

    // The Desktop-held loopback proof asks the person for no password or
    // identity form. It atomically creates the sole machine owner and session.
    const claimed = await fetch(`${origin}/v1/rpc/auth.setup.claim`, {
      body: JSON.stringify({
        kind: "local-machine-owner",
        token: "personal-owner-claim".padEnd(32, "x"),
        present: true, // Accepted for older Desktops, ignored by this Host.
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({
            [hostApiVersionHeader]: String(hostApiVersion),
            "content-type": "application/json",
            origin,
          }),
        ),
      },
      method: "POST",
    });
    expect(claimed.status).toBe(200);
    const sessionHeaders = {
      [hostApiVersionHeader]: String(hostApiVersion),
      cookie: responseCookies(claimed).join("; "),
      origin,
    };
    const bootstrap = await testRpcData(
      origin,
      "personal.shell.get",
      {},
      { headers: sessionHeaders },
    );
    expect(bootstrap.session.user.displayName).toBe("You");
    expect(bootstrap.session.sessionSurface).toBe("canonical");
    expect(bootstrap.session.sessionId).toMatch(/^ses_/u);
    expect(
      await runtime.store.database
        .selectFrom("authSessions")
        .select("signedInAt")
        .where("id", "=", bootstrap.session.sessionId!)
        .executeTakeFirstOrThrow(),
    ).toEqual({ signedInAt: null });
    const settings = await testResourceData(origin, "settings", { headers: sessionHeaders });
    expect(settings.settings?.agentHome).toEqual({
      computerId: mainRunner.fence.runnerId,
      path: join(dataDirectory, "home"),
    });
    // Setup is spent. The Main Runner enrollment stays replayable so a
    // supervisor that restarts mid-handshake can finish against the same
    // record instead of minting a second one.
    await expect(
      jsonFetch(bootstrapUrl, { headers: localSupervisorHeaders }),
    ).resolves.toMatchObject({
      runnerEnrollmentToken: offered.runnerEnrollmentToken,
      setupUrl: null,
    });

    // A supervisor retry restores the same local owner instead of creating a
    // second identity or asking for recovery credentials.
    const enrollmentBeforeRecovery = await runtime.store.database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();
    const restored = await fetch(`${origin}/v1/rpc/auth.setup.claim`, {
      body: JSON.stringify({
        kind: "local-machine-owner",
        token: "personal-owner-claim".padEnd(32, "x"),
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({
            [hostApiVersionHeader]: String(hostApiVersion),
            "content-type": "application/json",
            origin,
          }),
        ),
      },
      method: "POST",
    });
    expect(restored.status).toBe(200);
    expect((await restored.json()) as object).toMatchObject({
      data: {
        session: expect.objectContaining({
          user: expect.objectContaining({ id: bootstrap.session.user.id }),
        }),
      },
      ok: true,
    });
    await expect(
      runtime.store.database.selectFrom("ownerEnrollments").selectAll().executeTakeFirstOrThrow(),
    ).resolves.toEqual(enrollmentBeforeRecovery);

    // Private network access is a separately signed HTTPS route. A wrong
    // reverse-proxy Origin cannot consume the code, while the exact route can.
    const privateOrigin = "https://personal.tailnet.example";
    const configuredPrivate = await asRemoteAccessStep(
      runtime.store.database,
      "private",
      () =>
        fetch(`${origin}/v1/personal-remote-access`, {
          body: JSON.stringify({ mode: "private", routeOrigin: privateOrigin, schemaVersion: 1 }),
          headers: {
            [hostApiVersionHeader]: String(hostApiVersion),
            ...Object.fromEntries(
              new Headers({
                ...sessionHeaders,
                [hostApiVersionHeader]: String(hostApiVersion),
                "content-type": "application/json",
              }),
            ),
          },
          method: "PUT",
        }),
      privateOrigin,
    );
    expect(configuredPrivate.status).toBe(200);
    const privateStatus = PersonalRemoteAccessStatusSchema.parse(await configuredPrivate.json());
    expect(privateStatus).toMatchObject({ generation: 1, mode: "private" });
    const accessRoute = PersonalHostAccessRouteEnvelopeSchema.parse(
      await jsonFetch(`${origin}/.well-known/opensteer/personal-access-route`),
    );
    expect(accessRoute.document).toMatchObject({
      authority: expect.objectContaining({ canonicalOrigin: origin }),
      route: { generation: 1, kind: "private", origin: privateOrigin },
    });
    // Pairing-code minting and exchange are gone; existing private-route sessions
    // created before removal still work for both cookie and header delivery.
    const retiredPairing = await fetch(`${origin}/v1/personal-remote-access/pairing-codes`, {
      body: "{}",
      headers: {
        ...sessionHeaders,
        [hostApiVersionHeader]: String(hostApiVersion),
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(retiredPairing.status).toBe(404);
    const remoteCredential = await seedExistingPrivateSession(runtime.store.database, {
      authSecret: config.authSecret,
      delivery: "cookie",
      routeGeneration: privateStatus.generation,
      routeOrigin: privateOrigin,
      userId: bootstrap.session.user.id,
    });
    const remoteCookies = [`__Host-opensteer.session=${encodeURIComponent(remoteCredential)}`];
    const remoteHeaders = {
      ...httpsIngress(privateOrigin),
      [hostApiVersionHeader]: String(hostApiVersion),
      cookie: remoteCookies.join("; "),
      origin: privateOrigin,
    };
    const remoteBootstrap = await testRpcData(
      origin,
      "personal.shell.get",
      {},
      { headers: remoteHeaders },
    );
    expect(remoteBootstrap.session).toMatchObject({
      sessionSurface: "personal-remote",
      user: expect.objectContaining({ id: bootstrap.session.user.id }),
    });
    const nativeCredential = await seedExistingPrivateSession(runtime.store.database, {
      authSecret: config.authSecret,
      delivery: "header",
      routeGeneration: privateStatus.generation,
      routeOrigin: privateOrigin,
      userId: bootstrap.session.user.id,
    });
    const nativeSession = { credential: { token: nativeCredential } };
    const nativeHeaders = {
      authorization: `PersonalRemote ${nativeSession.credential.token}`,
    };
    await expect(
      testRpcData(origin, "personal.shell.get", {}, { headers: nativeHeaders }).then(
        ({ session }) => session,
      ),
    ).resolves.toMatchObject({
      sessionSurface: "personal-remote",
      user: expect.objectContaining({ id: bootstrap.session.user.id }),
    });

    // Owner sessions can request Connect work, but cannot read executor credentials.
    for (const action of ["provision", "rotate"]) {
      for (const privateExecutor of [false, true]) {
        const response = await fetch(
          `${origin}/v1/personal-remote-access/${privateExecutor ? "executor/" : ""}connect-${action}`,
          {
            body: JSON.stringify({
              hostInstanceId: accessRoute.document.authority.hostInstanceId,
              operationId: `cop_${crypto.randomUUID()}`,
              ...(action === "provision" ? { localOrigin: origin } : {}),
            }),
            headers: {
              [hostApiVersionHeader]: String(hostApiVersion),
              ...Object.fromEntries(
                new Headers({ ...nativeHeaders, "content-type": "application/json" }),
              ),
            },
            method: "POST",
          },
        );
        expect(response.status).toBe(privateExecutor ? 403 : 404);
        expect(await response.text()).not.toContain("tunnelToken");
      }
    }

    // A header credential presented as a cookie is not that session, and an
    // authorization header the Host cannot read never reaches the cookie arm.
    const wrongFamily = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      {
        headers: {
          ...remoteHeaders,
          cookie: `__Host-opensteer.session=${encodeURIComponent(nativeSession.credential.token)}`,
        },
      },
    );
    expect(wrongFamily.status).toBe(401);
    const cookieAsHeader = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      { headers: { authorization: `PersonalRemote ${remoteCredential}` } },
    );
    expect(cookieAsHeader.status).toBe(401);
    // Cookie names cannot change a credential's pinned delivery family or
    // turn a routed cookie into a canonical one.
    for (const [label, cookie] of [
      [
        "header token, canonical name",
        `opensteer.session=${encodeURIComponent(nativeSession.credential.token)}`,
      ],
      [
        "header token, remote name",
        `__Host-opensteer.session=${encodeURIComponent(nativeSession.credential.token)}`,
      ],
      ["cookie token, canonical name", `opensteer.session=${encodeURIComponent(remoteCredential)}`],
    ] as const) {
      const renamed = await testRpcRequest(
        origin,
        "personal.shell.get",
        {},
        { headers: { cookie, origin } },
      );
      expect(renamed.status, label).toBe(401);
    }
    for (const authorization of ["Foo x", "PersonalRemote"]) {
      const unreadable = await testRpcRequest(
        origin,
        "personal.shell.get",
        {},
        { headers: { ...sessionHeaders, authorization } },
      );
      expect(unreadable.status, authorization).toBe(401);
    }

    // A remote owner can turn access Off. The generation advances and both
    // remote delivery families are revoked in the same database transaction.
    const disabled = await asRemoteAccessStep(
      runtime.store.database,
      "off",
      () =>
        fetchWithExplicitHost(`${origin}/v1/personal-remote-access`, {
          body: JSON.stringify({ mode: "off", routeOrigin: null, schemaVersion: 1 }),
          headers: {
            [hostApiVersionHeader]: String(hostApiVersion),
            ...Object.fromEntries(
              new Headers({ ...remoteHeaders, "content-type": "application/json" }),
            ),
          },
          method: "PUT",
        }),
      null,
    );
    expect(disabled.status).toBe(200);
    await expect(disabled.json()).resolves.toMatchObject({
      generation: 2,
      mode: "off",
      route: null,
    });
    const revokedBootstrap = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      {
        headers: remoteHeaders,
      },
    );
    // The route is gone, so its origin is no longer one of the Home's own: a request stating it
    // is refused as another origin's (G2), whatever it carries. The remote session ended with the
    // route, which the same cookie shows from no origin at all: not signed in.
    expect(revokedBootstrap.status).toBe(403);
    const revokedCookie = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      {
        headers: {
          [hostApiVersionHeader]: String(hostApiVersion),
          ...httpsIngress(privateOrigin),
          cookie: remoteHeaders.cookie,
          "sec-fetch-site": "same-origin",
        },
      },
    );
    expect(revokedCookie.status).toBe(401);
    // Rotation is delivery-blind: the phone's credential dies with the cookie.
    const revokedNative = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      { headers: nativeHeaders },
    );
    expect(revokedNative.status).toBe(401);

    // Link the existing loopback authority to the pinned Account issuer. The
    // completion JWT audience is the loopback canonical origin; it does not
    // replace that authority with the future Connect route.
    const authority = HostDescriptorSchema.parse(await jsonFetch(`${origin}/.well-known/opensteer`))
      .authority.document;
    const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const accountIdentity = { issuer: accountIssuer.origin, subject: accountId };
    const issuedAt = Math.floor(Date.now() / 1_000);
    const challengeId = `phc_${crypto.randomUUID()}`;
    const completionGrantId = `phg_${crypto.randomUUID()}`;
    const linkGeneration = "l".repeat(43);
    const hostCredential = `osc_${"h".repeat(43)}`;
    activationExpectation = {
      challengeId,
      deploymentId: authority.deploymentId,
      hostCredential,
      linkGeneration,
    };
    const completionGrant = await new SignJWT({
      account: accountIdentity,
      authority,
      challengeId,
      linkGeneration,
      tokenUse: "opensteer-personal-host-account-link",
    })
      .setProtectedHeader({ alg: "EdDSA", kid: accountSigningKeyId })
      .setAudience(origin)
      .setExpirationTime(issuedAt + 120)
      .setIssuedAt(issuedAt)
      .setIssuer(accountIssuer.origin)
      .setJti(completionGrantId)
      .setSubject(accountId)
      .sign(accountSigningKeys.privateKey);
    const linked = await fetch(`${origin}/v1/personal-remote-access/account-link/consume`, {
      body: JSON.stringify(
        await sealedLinkCompletion(
          origin,
          sessionHeaders,
          accountIdentity,
          challengeId,
          completionGrant,
          hostCredential,
          linkGeneration,
        ),
      ),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({
            ...sessionHeaders,
            [hostApiVersionHeader]: String(hostApiVersion),
            "content-type": "application/json",
          }),
        ),
      },
      method: "POST",
    });
    expect(linked.status, await linked.clone().text()).toBe(200);
    const activationCall = personalAccountGrantFetch.mock.calls.find(([input]) => {
      const url = new URL(input.toString());
      return (
        url.origin === accountIssuer.origin &&
        url.pathname === "/v1/host/personal-account-link/activate"
      );
    });
    expect(activationCall?.[1]).toMatchObject({
      headers: expect.objectContaining({ authorization: `Bearer ${hostCredential}` }),
      method: "POST",
      redirect: "manual",
    });
    expect(JSON.parse(String(activationCall?.[1]?.body))).toEqual({
      challengeId,
      linkGeneration,
    });
    await expect(linked.json()).resolves.toMatchObject({
      accountLink: { generation: linkGeneration, ...accountIdentity },
      mode: "off",
      schemaVersion: 2,
    });
    const connectOrigin = "https://personal.connect.opensteer.test";
    const configuredConnect = await asRemoteAccessStep(
      runtime.store.database,
      "connect",
      () =>
        fetch(`${origin}/v1/personal-remote-access`, {
          body: JSON.stringify({ mode: "connect", routeOrigin: connectOrigin, schemaVersion: 1 }),
          headers: {
            [hostApiVersionHeader]: String(hostApiVersion),
            ...Object.fromEntries(
              new Headers({
                ...sessionHeaders,
                [hostApiVersionHeader]: String(hostApiVersion),
                "content-type": "application/json",
              }),
            ),
          },
          method: "PUT",
        }),
      connectOrigin,
    );
    expect(configuredConnect.status).toBe(200);
    const connectStatus = PersonalRemoteAccessStatusSchema.parse(await configuredConnect.json());
    expect(connectStatus).toMatchObject({
      accountLink: { generation: linkGeneration, ...accountIdentity },
      generation: 3,
      mode: "connect",
      schemaVersion: 2,
    });
    const connectRoute = PersonalHostAccessRouteEnvelopeSchema.parse(connectStatus.route);
    const oldGrantId = `ahs_${crypto.randomUUID()}`;
    await runtime.store.database
      .insertInto("personalRemoteSessionGrantUses")
      .values({
        consumedAt: new Date(Date.now() - 11 * 60_000),
        generation: connectStatus.generation,
        grantId: oldGrantId,
      })
      .executeTakeFirstOrThrow();
    const sessionGrantId = `ahs_${crypto.randomUUID()}`;
    const sessionGrant = await new SignJWT({
      account: accountIdentity,
      authority,
      clientSurface: "desktop",
      deploymentId: authority.deploymentId,
      personalHostAccessRouteEnvelopeSha256: personalHostAccessRouteEnvelopeSha256(connectRoute),
      route: connectRoute.document,
      routeGeneration: connectRoute.document.route.generation,
      targetKind: "personal-connect",
      tokenUse: "opensteer-account-host-session",
    })
      .setProtectedHeader({ alg: "EdDSA", kid: accountSigningKeyId })
      .setAudience(origin)
      .setExpirationTime(issuedAt + 120)
      .setIssuedAt(issuedAt)
      .setIssuer(accountIssuer.origin)
      .setJti(sessionGrantId)
      .setSubject(accountId)
      .sign(accountSigningKeys.privateKey);
    const sessionCredential = {
      expectedRoute: connectRoute,
      grant: sessionGrant,
      kind: "account-connect-grant",
    };
    const sessionBody = JSON.stringify({
      credential: sessionCredential,
      credentialDelivery: "cookie",
      schemaVersion: 2,
    });
    const connectHost = httpsIngress(connectOrigin);
    const connectIngress = { "content-type": "application/json", ...connectHost };
    const missingRouteOrigin = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: sessionBody,
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers({ "content-type": "application/json" })),
      },
      method: "POST",
    });
    expect(missingRouteOrigin.status).toBe(403);
    // A desktop grant is signed for cookie delivery. Asking for the header
    // family names the native surface, which this grant is not.
    const wrongDelivery = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: JSON.stringify({
        credential: sessionCredential,
        credentialDelivery: "header",
        schemaVersion: 2,
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(connectIngress)),
      },
      method: "POST",
    });
    expect(wrongDelivery.status).toBe(403);
    const connected = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: sessionBody,
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(connectIngress)),
      },
      method: "POST",
    });
    expect(connected.status).toBe(200);
    const connectRemoteCookie = connected.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-opensteer.session="));
    expect(connectRemoteCookie).toContain("HttpOnly");
    expect(connectRemoteCookie).toContain("Secure");
    expect(connectRemoteCookie).toContain("SameSite=Lax");
    expect(connectRemoteCookie).not.toContain("Domain=");
    await expect(
      runtime.store.database
        .selectFrom("personalRemoteSessionGrantUses")
        .select("grantId")
        .where("grantId", "=", oldGrantId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    await expect(
      runtime.store.database
        .selectFrom("personalRemoteSessionGrantUses")
        .select("grantId")
        .where("grantId", "=", sessionGrantId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ grantId: sessionGrantId });
    const replayedGrant = await fetch(`${origin}${sessionExchangePath}`, {
      body: sessionBody,
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({ "content-type": "application/json", origin: connectOrigin }),
        ),
      },
      method: "POST",
    });
    expect(replayedGrant.status).toBe(403);
    const portalOrigin = "https://portal.opensteer.test";
    const browserIssuedAt = Math.floor(Date.now() / 1_000);
    const signBrowserGrant = (grantId: string) =>
      new SignJWT({
        account: accountIdentity,
        authority,
        clientSurface: "browser",
        deploymentId: authority.deploymentId,
        personalHostAccessRouteEnvelopeSha256: personalHostAccessRouteEnvelopeSha256(connectRoute),
        portalOrigin,
        route: connectRoute.document,
        routeGeneration: connectRoute.document.route.generation,
        targetKind: "personal-connect",
        tokenUse: "opensteer-account-host-session",
      })
        .setProtectedHeader({ alg: "EdDSA", kid: accountSigningKeyId })
        .setAudience(origin)
        .setExpirationTime(browserIssuedAt + 120)
        .setIssuedAt(browserIssuedAt)
        .setIssuer(accountIssuer.origin)
        .setJti(grantId)
        .setSubject(accountId)
        .sign(accountSigningKeys.privateKey);
    const browserGrantId = `ahs_${crypto.randomUUID()}`;
    const browserGrant = await signBrowserGrant(browserGrantId);
    const browserExchangeHeaders = {
      "content-type": "application/x-www-form-urlencoded",
      host: new URL(connectOrigin).host,
      origin: portalOrigin,
      "x-forwarded-proto": "https",
    };
    const wrongPortal = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: browserGrant }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({ ...browserExchangeHeaders, origin: "https://other-portal.example" }),
        ),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(wrongPortal.status).toBe(403);
    const browserConnected = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: browserGrant }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(browserExchangeHeaders)),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(browserConnected.status, await browserConnected.clone().text()).toBe(303);
    expect(browserConnected.headers.get("location")).toBe("/");
    const browserCookie = browserConnected.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-opensteer.session="));
    expect(browserCookie).toContain("HttpOnly");
    expect(browserCookie).toContain("Secure");
    expect(browserCookie).toContain("SameSite=Lax");
    const browserCookiePair = browserCookie?.split(";", 1)[0] ?? "";
    const routeSocket = new WebSocket(
      `ws://127.0.0.1:${hostPort}/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      {
        headers: { ...connectHost, cookie: browserCookiePair, origin: connectOrigin },
      },
    );
    await new Promise<void>((resolve, reject) => {
      routeSocket.once("open", resolve);
      routeSocket.once("error", reject);
    });
    routeSocket.close();
    const refusedPortalSocket = new WebSocket(
      `ws://127.0.0.1:${hostPort}/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      {
        headers: { ...connectHost, cookie: browserCookiePair, origin: portalOrigin },
      },
    );
    await new Promise<void>((resolve, reject) => {
      refusedPortalSocket.once("unexpected-response", (_request, response) => {
        try {
          expect(response.statusCode).toBe(403);
          response.resume();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      refusedPortalSocket.once("open", () => reject(new Error("Portal-origin socket opened")));
      refusedPortalSocket.once("error", () => undefined);
    });
    const portalCannotMutate = await fetchWithExplicitHost(`${origin}/v1/rpc/commands.dispatch`, {
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        intent: { action: "configure", mode: "off", privateOrigin: null },
        type: "personal.remoteAccess.request",
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({
            "content-type": "application/json",
            ...connectHost,
            cookie: browserCookiePair,
            origin: portalOrigin,
          }),
        ),
      },
      method: "POST",
    });
    expect(portalCannotMutate.status).toBe(403);
    // The browser's session keeps the website grant it came from, vouched for as it was signed;
    // the desktop's keeps none.
    await expect(
      runtime.store.database
        .selectFrom("personalRemoteSessions")
        .select(["accountGrantId", "accountGrantConfirmedAt"])
        .where("accountGrantId", "is not", null)
        .execute(),
    ).resolves.toEqual([
      { accountGrantId: browserGrantId, accountGrantConfirmedAt: expect.any(Date) },
    ]);
    const browserRead = () =>
      testRpcRequest(
        origin,
        "personal.shell.get",
        {},
        { headers: { ...connectHost, cookie: browserCookiePair, "sec-fetch-site": "same-origin" } },
      );
    // Once the Account's word is older than a check, the browser's next request asks it again,
    // and only about that browser.
    await vi.waitFor(async () => {
      expect((await browserRead()).status).toBe(200);
      expect(browserSessionQuestions).toContainEqual([browserGrantId]);
    });
    expect(browserSessionQuestions.flat().every((id) => id === browserGrantId)).toBe(true);
    // Signing out on the website (or another account signing in there) ends the Account's session
    // behind the grant. The browser's next request, an ordinary read with no tab open, finds it
    // signed out and asks the person to sign in; its session here is gone. The desktop that signed
    // in with its own grant stays signed in.
    endedBrowserGrants.add(browserGrantId);
    await vi.waitFor(async () => expect((await browserRead()).status).toBe(401));
    // Refused at once; its session is deleted right after.
    const { database } = runtime.store;
    await vi.waitFor(() =>
      expect(
        database
          .selectFrom("personalRemoteSessions")
          .select("authSessionId")
          .where("accountGrantId", "=", browserGrantId)
          .executeTakeFirst(),
      ).resolves.toBeUndefined(),
    );
    const signedOutSocket = new WebSocket(
      `ws://127.0.0.1:${hostPort}/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      { headers: { ...connectHost, cookie: browserCookiePair, origin: connectOrigin } },
    );
    await new Promise<void>((resolve, reject) => {
      signedOutSocket.once("unexpected-response", (_request, response) => {
        try {
          // Refused as any ended session at the Connect address is: its cookie is no session.
          expect(response.statusCode).toBe(403);
          response.resume();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      signedOutSocket.once("open", () => reject(new Error("A signed-out browser's socket opened")));
      signedOutSocket.once("error", () => undefined);
    });
    const desktopSocket = new WebSocket(
      `ws://127.0.0.1:${hostPort}/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      {
        headers: {
          ...connectHost,
          cookie: connectRemoteCookie!.split(";", 1)[0]!,
          origin: connectOrigin,
        },
      },
    );
    await new Promise<void>((resolve, reject) => {
      desktopSocket.once("open", resolve);
      desktopSocket.once("error", reject);
    });
    desktopSocket.close();
    // A browser with the app open as its website sign-in ends: its open tab closes at the next
    // check, and it's signed out here too.
    const openTabGrantId = `ahs_${crypto.randomUUID()}`;
    const openTabConnected = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: await signBrowserGrant(openTabGrantId) }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(browserExchangeHeaders)),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(openTabConnected.status, await openTabConnected.clone().text()).toBe(303);
    const openTabCookie =
      openTabConnected.headers
        .getSetCookie()
        .find((value) => value.startsWith("__Host-opensteer.session="))
        ?.split(";", 1)[0] ?? "";
    const openTab = new WebSocket(
      `ws://127.0.0.1:${hostPort}/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      { headers: { ...connectHost, cookie: openTabCookie, origin: connectOrigin } },
    );
    const openTabClosed = new Promise<{ code: number; reason: string }>((resolve) =>
      openTab.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );
    await new Promise<void>((resolve, reject) => {
      openTab.once("open", resolve);
      openTab.once("error", reject);
    });
    endedBrowserGrants.add(openTabGrantId);
    await expect(openTabClosed).resolves.toEqual({ code: 4003, reason: "Session ended" });
    // The tab closes first; its session is deleted right after.
    await vi.waitFor(() =>
      expect(
        database
          .selectFrom("personalRemoteSessions")
          .select("authSessionId")
          .where("accountGrantId", "=", openTabGrantId)
          .executeTakeFirst(),
      ).resolves.toBeUndefined(),
    );
    const openTabRead = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      { headers: { ...connectHost, cookie: openTabCookie, "sec-fetch-site": "same-origin" } },
    );
    expect(openTabRead.status).toBe(401);
    // While the Account can't answer, a browser stays signed in, for a bounded time after the
    // Account last vouched for it; then it is signed out.
    const unansweredGrantId = `ahs_${crypto.randomUUID()}`;
    const unansweredConnected = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: await signBrowserGrant(unansweredGrantId) }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(browserExchangeHeaders)),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(unansweredConnected.status, await unansweredConnected.clone().text()).toBe(303);
    const unansweredCookie =
      unansweredConnected.headers
        .getSetCookie()
        .find((value) => value.startsWith("__Host-opensteer.session="))
        ?.split(";", 1)[0] ?? "";
    const unansweredRead = () =>
      testRpcRequest(
        origin,
        "personal.shell.get",
        {},
        { headers: { ...connectHost, cookie: unansweredCookie, "sec-fetch-site": "same-origin" } },
      );
    accountAnswersBrowserSessions = false;
    await vi.waitFor(async () => {
      expect((await unansweredRead()).status).toBe(200);
      expect(browserSessionQuestions).toContainEqual([unansweredGrantId]);
    });
    await vi.waitFor(async () => expect((await unansweredRead()).status).toBe(401), {
      timeout: 10_000,
    });
    accountAnswersBrowserSessions = true;
    const tamperedParts = browserGrant.split(".");
    const signature = tamperedParts[2]!;
    tamperedParts[2] = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
    const tampered = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: tamperedParts.join(".") }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(browserExchangeHeaders)),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(tampered.status).toBe(403);
    const wrongMediaType = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: browserGrant }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({ ...browserExchangeHeaders, "content-type": "text/plain" }),
        ),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(wrongMediaType.status).toBe(400);
    const staleRouteGrant = await new SignJWT({
      account: accountIdentity,
      authority,
      clientSurface: "browser",
      deploymentId: authority.deploymentId,
      personalHostAccessRouteEnvelopeSha256: personalHostAccessRouteEnvelopeSha256(connectRoute),
      portalOrigin,
      route: connectRoute.document,
      routeGeneration: connectRoute.document.route.generation,
      targetKind: "personal-connect",
      tokenUse: "opensteer-account-host-session",
    })
      .setProtectedHeader({ alg: "EdDSA", kid: accountSigningKeyId })
      .setAudience(origin)
      .setExpirationTime(browserIssuedAt + 120)
      .setIssuedAt(browserIssuedAt)
      .setIssuer(accountIssuer.origin)
      .setJti(`ahs_${crypto.randomUUID()}`)
      .setSubject(accountId)
      .sign(accountSigningKeys.privateKey);
    // Linking adopts the Account's name as the owner's, and keeps its email beside it.
    await vi.waitFor(
      async () =>
        expect(
          await runtime!.store.database
            .selectFrom("personalSettings")
            .select(["ownerName", "ownerNameAccount"])
            .executeTakeFirstOrThrow(),
          "The owner never took the linked Account's name",
        ).toMatchObject({
          ownerName: "Ada Lovelace",
          ownerNameAccount: expect.objectContaining({ email: "ada@example.com" }),
        }),
      { timeout: 5_000 },
    );
    // JWKS, activation, the identity publication that activation ends with, and the owner's name,
    // beside the questions about the browser's sign-in.
    expect(
      personalAccountGrantFetch.mock.calls.filter(
        ([input]) => !input.toString().endsWith("/v1/host/browser-sessions"),
      ),
    ).toHaveLength(4);
    expect(hostAuthorityPublications).toHaveLength(1);
    const connectDisabled = await asRemoteAccessStep(
      runtime.store.database,
      "off",
      () =>
        fetch(`${origin}/v1/personal-remote-access`, {
          body: JSON.stringify({ mode: "off", routeOrigin: null, schemaVersion: 1 }),
          headers: {
            [hostApiVersionHeader]: String(hostApiVersion),
            ...Object.fromEntries(
              new Headers({
                ...sessionHeaders,
                [hostApiVersionHeader]: String(hostApiVersion),
                "content-type": "application/json",
              }),
            ),
          },
          method: "PUT",
        }),
      null,
    );
    expect(connectDisabled.status).toBe(200);
    await expect(connectDisabled.json()).resolves.toMatchObject({
      generation: 4,
      mode: "off",
      route: null,
    });
    const staleRouteExchange = await fetchWithExplicitHost(`${origin}${sessionExchangePath}`, {
      body: new URLSearchParams({ grant: staleRouteGrant }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(browserExchangeHeaders)),
      },
      method: "POST",
      redirect: "manual",
    });
    expect(staleRouteExchange.status).toBe(403);
    const connectCookieHeader = connectRemoteCookie?.split(";", 1)[0];
    expect(connectCookieHeader).toBeDefined();
    const revokedConnect = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      {
        headers: { ...connectHost, cookie: connectCookieHeader!, origin: connectOrigin },
      },
    );
    // Remote access is off, so the Connect route's origin is no longer the Home's: a request
    // stating it is refused as another origin's (G2). Its session ended with the route, which
    // the same cookie shows from no origin at all: not signed in.
    expect(revokedConnect.status).toBe(403);
    const revokedConnectCookie = await testRpcRequest(
      origin,
      "personal.shell.get",
      {},
      {
        headers: { ...connectHost, cookie: connectCookieHeader!, "sec-fetch-site": "same-origin" },
      },
    );
    expect(revokedConnectCookie.status).toBe(401);
    await runtime.close();
    hostAuthorityPublications.length = 0;
    runtime = await createHostRuntime(config, {
      accountDirectoryFetch: personalAccountGrantFetch,
      personalAccountGrantFetch,
    });

    // A restart re-asserts the signed discovery envelope to the linked Account.
    await vi.waitFor(() => expect(hostAuthorityPublications).toHaveLength(1));
    expect(hostAuthorityPublications[0]).toEqual({
      authorization: `Bearer ${hostCredential}`,
      deploymentId: authority.deploymentId,
      method: "PUT",
    });
  });

  it("fences every Account-derived capability behind an activated link and cancels from activating", async () => {
    dataDirectory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-activating-link-")));
    const hostPort = await freePort();
    const ownerEnvironmentId = createId("environment");
    const accountIssuer = new URL("https://accounts.opensteer.test");
    const accountSigningKeys = generateKeyPairSync("ed25519");
    const accountSigningKeyId = "personal-account-fence-key";
    const accountJwk = await exportJWK(accountSigningKeys.publicKey);
    // The Account accepts the completion grant but never activates. That is
    // exactly the half-linked state a lost response leaves behind, and the one
    // this Host must refuse to treat as a link.
    let activationOutcome: "expired" | "not-found" = "expired";
    const accountCalls: string[] = [];
    const accountFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(input.toString());
      accountCalls.push(`${url.pathname}`);
      if (url.href === `${accountIssuer.origin}/api/auth/jwks`) {
        return Response.json({
          keys: [{ ...accountJwk, alg: "EdDSA", kid: accountSigningKeyId, use: "sig" }],
        });
      }
      if (
        url.origin === accountIssuer.origin &&
        url.pathname === "/v1/host/personal-account-link/activate"
      ) {
        return Response.json(
          {
            error: {
              code: "conflict",
              message: "reservation expired",
              reason: "personal-account-link-reservation-expired",
            },
          },
          { status: 409 },
        );
      }
      if (url.href === `${accountIssuer.origin}/v1/host/personal-account-link`) {
        if (activationOutcome === "not-found") {
          return Response.json(
            {
              error: {
                code: "not_found",
                message: "no link",
                reason: "personal-account-link-not-found",
              },
            },
            { status: 404 },
          );
        }
        return Response.json({
          deploymentId: HostDescriptorSchema.parse(
            await (await fetch(`http://localhost:${hostPort}/.well-known/opensteer`)).json(),
          ).authority.document.deploymentId,
          unlinked: true,
        });
      }
      throw new Error(`Unexpected Personal Account request: ${url.href}`);
    });
    const baseConfig = testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9"));
    const config: HostConfig = {
      ...baseConfig,
      // A Personal Deployment is single-user and loopback-only: nobody lends it
      // a machine from outside its own network.
      identity: {
        initialOwnerEnrollment: undefined,
        localPasswordEnabled: false,
        localOwnerClaimToken: "personal-owner-claim".padEnd(32, "x"),
        oidcConfigPath: undefined,
        signupPolicy: "invite-only",
      },
      exposure: "loopback",
      personalAccountIssuer: accountIssuer,
      canonicalOrigin: new URL(`http://localhost:${hostPort}`),
      deploymentShape: { kind: "personal" },
      personal: { environmentId: ownerEnvironmentId, agentHome: join(dataDirectory, "home") },
    };
    runtime = await createHostRuntime(config, {
      accountDirectoryFetch: accountFetch,
      personalAccountGrantFetch: accountFetch,
    });
    await runtime.listen();
    const origin = config.canonicalOrigin.origin;
    const claimed = await fetch(`${origin}/v1/rpc/auth.setup.claim`, {
      body: JSON.stringify({
        kind: "local-machine-owner",
        token: "personal-owner-claim".padEnd(32, "x"),
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(
          new Headers({
            [hostApiVersionHeader]: String(hostApiVersion),
            "content-type": "application/json",
            origin,
          }),
        ),
      },
      method: "POST",
    });
    expect(claimed.status).toBe(200);
    const sessionHeaders = {
      [hostApiVersionHeader]: String(hostApiVersion),
      cookie: responseCookies(claimed).join("; "),
      origin,
    };
    accountCaller = await attachHostingComputer(runtime, config, sessionHeaders);
    const jsonHeaders = {
      ...sessionHeaders,
      [hostApiVersionHeader]: String(hostApiVersion),
      "content-type": "application/json",
    };

    const authority = HostDescriptorSchema.parse(await jsonFetch(`${origin}/.well-known/opensteer`))
      .authority.document;
    const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const accountIdentity = { issuer: accountIssuer.origin, subject: accountId };
    const issuedAt = Math.floor(Date.now() / 1_000);
    const challengeId = `phc_${crypto.randomUUID()}`;
    const linkGeneration = "l".repeat(43);
    const hostCredential = `osc_${"h".repeat(43)}`;
    const completionGrant = await new SignJWT({
      account: accountIdentity,
      authority,
      challengeId,
      linkGeneration,
      tokenUse: "opensteer-personal-host-account-link",
    })
      .setProtectedHeader({ alg: "EdDSA", kid: accountSigningKeyId })
      .setAudience(origin)
      .setExpirationTime(issuedAt + 120)
      .setIssuedAt(issuedAt)
      .setIssuer(accountIssuer.origin)
      .setJti(`phg_${crypto.randomUUID()}`)
      .setSubject(accountId)
      .sign(accountSigningKeys.privateKey);

    // The grant is valid, so the Host durably owns the link — but the Account
    // refuses to activate it, and the refusal is named rather than described.
    const consumed = await fetch(`${origin}/v1/personal-remote-access/account-link/consume`, {
      body: JSON.stringify(
        await sealedLinkCompletion(
          origin,
          sessionHeaders,
          accountIdentity,
          challengeId,
          completionGrant,
          hostCredential,
          linkGeneration,
        ),
      ),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(jsonHeaders)),
      },
      method: "POST",
    });
    expect(consumed.status).toBe(409);
    expect(await consumed.json()).toMatchObject({
      error: { code: "conflict", reason: "personal-account-link-reservation-expired" },
    });
    await expect(
      runtime.store.database
        .selectFrom("personalRemoteAccountLink")
        .select("state")
        .where("singletonKey", "=", "opensteer-account")
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "activating" });

    // A second challenge cannot be approved while that row holds the one slot.
    const secondProof = await fetch(`${origin}/v1/personal-remote-access/account-link/proof`, {
      body: JSON.stringify({
        account: accountIdentity,
        authorityEnvelope: HostDescriptorSchema.parse(
          await jsonFetch(`${origin}/.well-known/opensteer`),
        ).authority,
        completionFormat: "sealed-v1",
        challengeCredential: `olc_${"a".repeat(43)}`,
        challengeId: `phc_${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(jsonHeaders)),
      },
      method: "POST",
    });
    expect(secondProof.status).toBe(409);

    // Connect is the capability the link grants, and every door to it is shut.
    const connectRefused = await fetch(`${origin}/v1/personal-remote-access`, {
      body: JSON.stringify({
        mode: "connect",
        routeOrigin: "https://personal.connect.opensteer.test",
        schemaVersion: 1,
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(jsonHeaders)),
      },
      method: "PUT",
    });
    expect(connectRefused.status).toBe(409);
    expect(await connectRefused.json()).toMatchObject({
      error: { message: "Sign in to your Opensteer account first." },
    });
    const projectionRefused = await fetch(
      `${origin}/v1/personal-remote-access/connect-projection`,
      {
        body: JSON.stringify({ expectedAccessRoute: null, schemaVersion: 2, state: "disabled" }),
        headers: {
          [hostApiVersionHeader]: String(hostApiVersion),
          ...Object.fromEntries(new Headers(jsonHeaders)),
        },
        method: "PUT",
      },
    );
    expect(projectionRefused.status).toBe(403);
    const revokeRefused = await fetch(`${origin}/v1/personal-remote-access/connect-resource`, {
      body: JSON.stringify({
        hostInstanceId: authority.hostInstanceId,
        operationId: `cop_${crypto.randomUUID()}`,
      }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(jsonHeaders)),
      },
      method: "DELETE",
    });
    expect(revokeRefused.status).toBe(409);
    // No Connect route exists, so no Account session grant can be exchanged
    // for one either: the exchange is fenced by the same unreachable state.
    expect(
      await jsonFetch(`${origin}/v1/personal-remote-access`, { headers: sessionHeaders }),
    ).toMatchObject({ mode: "off", route: null });

    // Every owner device sees the same complete link and its activation state;
    // Account execution credentials remain on the Host.
    const privateOrigin = "https://personal.tailnet.example";
    const configuredPrivate = await asRemoteAccessStep(
      runtime.store.database,
      "private",
      () =>
        jsonFetch(`${origin}/v1/personal-remote-access`, {
          body: JSON.stringify({ mode: "private", routeOrigin: privateOrigin, schemaVersion: 1 }),
          headers: jsonHeaders,
          method: "PUT",
        }),
      privateOrigin,
    );
    expect(configuredPrivate).toMatchObject({
      accountLink: { ...accountIdentity, generation: linkGeneration, state: "activating" },
    });
    const ownerRow = await runtime.store.database
      .selectFrom("users")
      .select("id")
      .where("disabledAt", "is", null)
      .executeTakeFirstOrThrow();
    const privateCookie = await seedExistingPrivateSession(runtime.store.database, {
      authSecret: config.authSecret,
      delivery: "cookie",
      routeGeneration: configuredPrivate.generation,
      routeOrigin: privateOrigin,
      userId: ownerRow.id,
    });
    const remoteHeaders = {
      ...httpsIngress(privateOrigin),
      cookie: `__Host-opensteer.session=${encodeURIComponent(privateCookie)}`,
      origin: privateOrigin,
    };
    const remoteStatus = await jsonFetch(`${origin}/v1/personal-remote-access`, {
      headers: remoteHeaders,
    });
    expect(remoteStatus).toEqual(configuredPrivate);
    expect(remoteStatus.accountLink).toEqual({
      ...accountIdentity,
      generation: linkGeneration,
      state: "activating",
    });
    const remoteAdministration = await testRpcData(
      origin,
      "personal.remoteAccess.get",
      {},
      {
        headers: remoteHeaders,
      },
    );
    expect(remoteAdministration.access).toEqual(remoteStatus);
    for (const status of [remoteStatus, remoteAdministration]) {
      const serialized = JSON.stringify(status);
      expect(serialized).not.toContain(hostCredential);
      expect(serialized).not.toContain(completionGrant);
      expect(serialized).not.toContain("tunnelToken");
    }

    // Cancelling an activating link is one call, and the Account answering
    // "no such link" is a durable answer that completes it rather than a
    // failure that strands the owner half-linked.
    activationOutcome = "not-found";
    await asRemoteAccessStep(
      runtime.store.database,
      "off",
      () =>
        fetch(`${origin}/v1/personal-remote-access`, {
          body: JSON.stringify({ mode: "off", routeOrigin: null, schemaVersion: 1 }),
          headers: {
            [hostApiVersionHeader]: String(hostApiVersion),
            ...Object.fromEntries(new Headers(jsonHeaders)),
          },
          method: "PUT",
        }),
      null,
    );
    const removed = await fetch(`${origin}/v1/personal-remote-access/account-unlink/remove-link`, {
      body: JSON.stringify({ schemaVersion: 1 }),
      headers: {
        [hostApiVersionHeader]: String(hostApiVersion),
        ...Object.fromEntries(new Headers(jsonHeaders)),
      },
      method: "POST",
    });
    expect(removed.status, await removed.clone().text()).toBe(204);
    await expect(
      runtime.store.database
        .selectFrom("personalRemoteAccountLink")
        .select("state")
        .where("singletonKey", "=", "opensteer-account")
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    expect(
      await jsonFetch(`${origin}/v1/personal-remote-access`, { headers: sessionHeaders }),
    ).toMatchObject({ accountLink: null });
    expect(accountCalls).toContain("/v1/host/personal-account-link");
  });

  it("does not expose the local bootstrap route on a reachable Host", async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-hosted-bootstrap-"));
    const hostPort = await freePort();
    const config = testHostConfig(hostPort, dataDirectory, new URL("http://127.0.0.1:9"));
    runtime = await createHostRuntime(config);
    await runtime.listen();

    const response = await fetch(`${config.canonicalOrigin.origin}/v1/local-bootstrap`);
    expect(response.status).toBe(404);
  });
});

async function seedExistingPrivateSession(
  database: OpensteerStore["database"],
  input: {
    readonly authSecret: string;
    readonly delivery: "cookie" | "header";
    readonly routeGeneration: number | string;
    readonly routeOrigin: string;
    readonly userId: import("@opensteer/core").UserId;
  },
): Promise<string> {
  const now = new Date();
  const id = createId("authSession");
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000);
  const absoluteExpiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
  await database
    .insertInto("authSessions")
    .values({
      absoluteExpiresAt,
      createdAt: now,
      deviceLabel: "Existing paired device",
      expiresAt,
      id,
      ipAddress: null,
      lastSeenAt: now,
      token,
      updatedAt: now,
      userAgent: null,
      userId: input.userId,
    })
    .executeTakeFirstOrThrow();
  await database
    .insertInto("personalRemoteSessions")
    .values({
      authSessionId: id,
      createdAt: now,
      delivery: input.delivery,
      routeGeneration: input.routeGeneration,
      routeKind: "private",
      routeOrigin: input.routeOrigin,
    })
    .executeTakeFirstOrThrow();
  return `${token}.${createHmac("sha256", input.authSecret).update(token).digest("base64")}`;
}

function testHostConfig(hostPort: number, hostDataDirectory: string, _storageUrl: URL): HostConfig {
  return parseHostConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: databaseUrl ?? "postgres://unconfigured",
    OPENSTEER_AUTH_SECRET: "runtime-auth-secret".padEnd(40, "x"),
    OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: accessToken,
    OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    OPENSTEER_HOST_DATA_DIR: hostDataDirectory,
    OPENSTEER_PORT: String(hostPort),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: `http://127.0.0.1:${hostPort}`,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: hostingEnvironmentId,
    OPENSTEER_AGENT_HOME: join(hostDataDirectory, "home"),
  });
}

function withoutInitialOwner(config: HostConfig): HostConfig {
  return {
    ...config,
    identity: { ...config.identity, initialOwnerEnrollment: undefined },
  };
}

async function attachHostingComputer(
  runtime: PersonalHostRuntime,
  config: HostConfig,
  ownerHeaders: Record<string, string>,
  remoteAccess = false,
) {
  const local = await jsonFetch(`${config.canonicalOrigin.origin}/v1/local-bootstrap`, {
    headers: {
      authorization: `Bearer ${config.identity.localOwnerClaimToken}`,
      [hostApiVersionHeader]: String(hostApiVersion),
    },
  });
  const ownerId = (
    await runtime.store.database
      .selectFrom("ownerEnrollments")
      .select("consumedBy")
      .where("consumedBy", "is not", null)
      .executeTakeFirstOrThrow()
  ).consumedBy!;
  const computerId = createId("runner");
  return connectCallerMachine(
    {
      runtime,
      store: runtime.store,
      config,
      hostPort: config.port,
      origin: config.canonicalOrigin,
      ownerId,
      ownerHeaders,
      hostingComputerId: computerId,
      ownerEnvironmentId: config.personal!.environmentId,
      agentHome: { computerId, path: config.personal!.agentHome },
      remoteAccess,
    } as unknown as MachineAccessWireHost,
    { name: "Hosting computer", token: local.runnerEnrollmentToken },
  );
}

async function initializeOwnerSession(origin: string): Promise<void> {
  const claimed = await fetch(`${origin}/v1/rpc/auth.setup.claim`, {
    method: "POST",
    headers: {
      [hostApiVersionHeader]: String(hostApiVersion),
      ...Object.fromEntries(
        new Headers({
          [hostApiVersionHeader]: String(hostApiVersion),
          "content-type": "application/json",
          origin,
        }),
      ),
    },
    body: JSON.stringify({ kind: "local-machine-owner", token: accessToken }),
  });
  if (!claimed.ok) throw new Error(`Owner claim failed: ${claimed.status}`);
  ownerSessionHeaders = { cookie: responseCookies(claimed).join("; "), origin };
  const bootstrap = await fetch(`${origin}/v1/local-bootstrap`, {
    headers: {
      [hostApiVersionHeader]: String(hostApiVersion),
      ...Object.fromEntries(new Headers({ authorization: `Bearer ${accessToken}` })),
    },
  });
  runnerToken = ((await bootstrap.json()) as { runnerEnrollmentToken: string })
    .runnerEnrollmentToken;
}

function responseCookies(response: Response): string[] {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .filter((value): value is string => Boolean(value));
}

async function administratorId(store: OpensteerStore) {
  const user = await store.firstUser();
  const full = user ? await store.userById(user.id) : null;
  if (!full) {
    throw new Error("Test administrator has not been initialized");
  }
  return full.id;
}

function waitForRunnerExecution(socket: WebSocket): Promise<
  Extract<HostToRunnerMessage, { type: "host.command" }> & {
    readonly command: Extract<
      Extract<HostToRunnerMessage, { type: "host.command" }>["command"],
      { type: "run.execute" }
    >;
  }
> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("timed out waiting for run.execute")),
      10_000,
    );
    const receive = (frame: WebSocket.RawData) => {
      const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
      if (message.type !== "host.command" || message.command.type !== "run.execute") return;
      clearTimeout(timeout);
      socket.off("message", receive);
      resolve(message as Parameters<typeof resolve>[0]);
    };
    socket.on("message", receive);
  });
}

/** Accepts a Run and answers it, as a Runner whose engine works does, or fails it. */
function answerRun(
  socket: WebSocket,
  dispatched: Awaited<ReturnType<typeof waitForRunnerExecution>>,
  failure?: RunFailure,
): void {
  const fence = runnerFence(dispatched);
  const { commandId, context, correlationId } = dispatched.command;
  const run = {
    bindingGeneration: context.bindingGeneration,
    runId: context.runId,
    threadId: context.threadId,
  };
  const event = (ordinal: number, type: string, data: Record<string, unknown>) => ({
    event: {
      ...run,
      data,
      emittedAt: new Date().toISOString(),
      environmentId: context.environmentId,
      ordinal,
      type,
    },
    type: "runner.event",
  });
  for (const message of [
    { commandId, correlationId, type: "runner.command-accepted" },
    {
      ...run,
      harnessInstanceId: context.harnessInstanceId,
      providerSessionId: context.providerSessionId,
      providerSessionReference: "codex:00000000-0000-4000-8000-000000000001",
      type: "runner.session-bound",
    },
    event(0, "run.started", { status: "running" }),
    event(1, "assistant.message", {
      content: [{ text: "Done.", type: "text" }],
      messageId: createId("message"),
    }),
    failure
      ? event(2, "run.failed", { ...failure })
      : event(2, "run.completed", { status: "completed" }),
  ])
    socket.send(JSON.stringify({ ...fence, ...message }));
}

async function attachThreadSocket(socket: WebSocket, threadId: ThreadId) {
  socket.on("message", (data) => {
    const parsed = ScopedHostMessageSchema.safeParse(JSON.parse(data.toString()));
    if (!parsed.success) return;
    const frame = parsed.data;
    if (!("throughSequence" in frame)) return;
    const { subscriptionId, generation, throughSequence } = frame;
    socket.send(
      JSON.stringify({ type: "client.ack", subscriptionId, generation, throughSequence }),
    );
  });
  const ready = waitForMessage(socket, (raw) => {
    const frame = ScopedHostMessageSchema.safeParse(raw);
    return (
      frame.success &&
      frame.data.type === "host.synchronized" &&
      frame.data.subscriptionId === "detail:0"
    );
  });
  socket.send(
    JSON.stringify({
      type: "client.attach",
      apiVersion: hostApiVersion,
      generation: 1,
      interests: [],
      installed: {},
      selected: { subscriptionId: "detail:0", generation: 1, scope: { kind: "thread", threadId } },
    }),
  );
  await ready;
}

function observeRunnerDisconnect(socket: WebSocket, environmentId: EnvironmentId, origin: string) {
  const connected = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const deadline = setTimeout(
    () => disconnected.reject(new Error("timed out waiting for the environment to disconnect")),
    10_000,
  );
  let reading = Promise.resolve();
  const read = async () => {
    const { data } = await testRpcData(
      origin,
      "resources.detail.get",
      { kind: "environment" },
      { headers: authorization(accessToken) },
    );
    const status =
      data.kind === "environment"
        ? data.environments.find(({ id }) => id === environmentId)?.status
        : undefined;
    if (status === "connected") connected.resolve();
    if (status === "disconnected") disconnected.resolve();
  };
  const receive = (raw: WebSocket.RawData) => {
    const parsed = ScopedHostMessageSchema.safeParse(JSON.parse(raw.toString()));
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "host.snapshot" || frame.type === "host.changes") {
      const { subscriptionId, generation, throughSequence } = frame;
      socket.send(
        JSON.stringify({ type: "client.ack", subscriptionId, generation, throughSequence }),
      );
    }
    if (frame.type === "host.resource" && frame.revisions.environment)
      reading = reading.then(read).catch((cause: unknown) => disconnected.reject(cause));
  };
  socket.on("message", receive);
  socket.send(
    JSON.stringify({
      type: "client.attach",
      apiVersion: hostApiVersion,
      generation: 1,
      interests: ["environment"],
      installed: {},
    }),
  );
  const outcome = disconnected.promise
    .catch((cause: unknown) => {
      const error = new Error(`No disconnected observation arrived for ${environmentId}`, {
        cause,
      });
      connected.reject(error);
      throw error;
    })
    .finally(() => {
      clearTimeout(deadline);
      socket.off("message", receive);
    });
  void outcome.catch(() => undefined);
  return { connected: connected.promise, disconnected: outcome };
}

async function waitForRunItem(socket: WebSocket, status: "failed" | "completed") {
  const observed = new Set<string>();
  const runIn = (frame: import("@opensteer/protocol/personal-sync").ScopedHostMessage) => {
    if (frame.type === "host.text" || frame.subscriptionId !== "detail:0") return;
    const cards =
      frame.type === "host.changes"
        ? frame.changes.flatMap((change) =>
            change.entityKind === "item" && change.operation === "upsert" ? [change.value] : [],
          )
        : frame.type === "host.snapshot" && "items" in frame.snapshot
          ? frame.snapshot.items
          : [];
    return cards.find((item) => item.kind === "run" && item.view.status === status);
  };
  const raw = await waitForMessage(socket, (raw) => {
    const parsed = ScopedHostMessageSchema.safeParse(raw);
    if (!parsed.success) {
      observed.add(raw.type);
      return false;
    }
    const frame = parsed.data;
    observed.add(`${"subscriptionId" in frame ? frame.subscriptionId : "live"} ${frame.type}`);
    return runIn(frame) !== undefined;
  }).catch((error: unknown) => {
    throw new Error(`No ${status} Run card arrived. Frames observed: ${[...observed].join(", ")}`, {
      cause: error,
    });
  });
  return runIn(ScopedHostMessageSchema.parse(raw));
}
async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for durable state");
}

// The Host seeds an Environment's default harness in its post-registration work,
// which can finish after enrollment has already answered the Runner.
async function seededHarness(store: PersonalHostRuntime["store"], environmentId: EnvironmentId) {
  await waitForCondition(
    async () => (await store.listHarnessInstances({ environmentIds: [environmentId] })).length > 0,
  );
  const [harness] = await store.listHarnessInstances({ environmentIds: [environmentId] });
  if (!harness) throw new Error("Default harness is missing");
  return harness;
}

function authorization(token: string): Record<string, string> {
  if (token === accessToken) {
    if (!ownerSessionHeaders) throw new Error("Test owner session has not been initialized");
    return ownerSessionHeaders;
  }
  return { authorization: `Bearer ${token}` };
}

function httpsIngress(origin: string) {
  return { host: new URL(origin).host, "x-forwarded-proto": "https" };
}

async function jsonFetch(url: string, init?: RequestInit): Promise<any> {
  const send = new Headers(init?.headers).has("host") ? fetchWithExplicitHost : fetch;
  const response = await send(url, {
    ...init,
    headers: {
      [hostApiVersionHeader]: String(hostApiVersion),
      ...Object.fromEntries(new Headers(init?.headers)),
    },
  });
  const body = (await response.json()) as any;
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

function openWebSocket(url: string, token?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      url + (url.includes("?") ? "&" : "?") + "opensteer_api_version=" + hostApiVersion,
      token ? { headers: authorization(token) } : undefined,
    );
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

/**
 * An agent-executing computer's descriptor from the flat fixtures these tests
 * write. The agent facts belong to one module now; nothing else about these
 * Runners changed, so the fixtures stay flat and this assembles the shape.
 */
function agentsRunnerDescriptor(input: {
  readonly bootId: string;
  readonly capabilities?: readonly string[];
  readonly device?: unknown;
  readonly environmentIds: readonly string[];
  readonly harnessDrivers: readonly unknown[];
  readonly localStorage?: unknown;
  readonly name: string;
  readonly runnerId: string;
  readonly runnerKind: string;
  readonly runtimeVersion: string;
  readonly workspaceBackings?: readonly string[];
  readonly workspaceMounts?: readonly unknown[];
}): RunnerDescriptor {
  const descriptor = RunnerDescriptorSchema.parse({
    bootId: input.bootId,
    capabilities: [
      ...new Set([
        ...(input.capabilities ?? []),
        ...runExecuteRequiredCapabilities,
        "browser-page-input-v1",
        "run-events-v2",
      ]),
    ],
    ...(input.device === undefined ? {} : { device: input.device }),
    modules: {
      agents: {
        environmentIds: input.environmentIds,
        harnessDrivers: input.harnessDrivers,
        workspaceBackings: input.workspaceBackings ?? ["local-directory"],
        workspaceMounts: input.workspaceMounts ?? [],
      },
    },
    name: input.name,
    runnerId: input.runnerId,
    runnerKind: "main",
    runtimeVersion: input.runtimeVersion,
  });
  return descriptor;
}

async function enrollRunnerSocket(
  socket: WebSocket,
  descriptor: RunnerDescriptor,
  enrollmentToken: string,
  challengeInput: unknown,
): Promise<{
  readonly fence: RunnerConnectionFence;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}> {
  const challenge = RunnerChallengeSchema.parse(challengeInput);
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  const credential = RunnerEnrollmentCredentialSchema.parse({
    enrollmentToken,
    kind: "host-enrollment-token",
  });
  socket.send(
    JSON.stringify({
      challengeId: challenge.challengeId,
      credential,
      descriptor,
      publicKeyPem,
      signature: createRunnerEnrollmentSignature(pair.privateKey, {
        challenge,
        credential,
        descriptor,
        publicKeyPem,
      }),
      proofFormatVersion: 2,
      type: "runner.enroll",
    }),
  );
  const welcome = (await waitForMessage(
    socket,
    (message) => message.type === "host.welcome",
  )) as unknown as RunnerConnectionFence;
  // A Runner states the Runs it holds before the Host sends it any work.
  if (descriptor.modules.agents)
    socket.send(
      JSON.stringify({
        ...runnerFence(welcome),
        complete: true,
        executions: [],
        type: "runner.executions.attach",
      }),
    );
  return { fence: runnerFence(welcome), privateKey: pair.privateKey, publicKey: pair.publicKey };
}

async function openRunnerSocket(url: string): Promise<{
  readonly challenge: { readonly type: string };
  readonly socket: WebSocket;
}> {
  const socket = new WebSocket(url);
  const challenge = waitForMessage(socket, (message) => message.type === "host.challenge");
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return { challenge: await challenge, socket };
}

function waitForMessage(
  socket: WebSocket,
  predicate: (message: { type: string }) => boolean,
): Promise<{ type: string }> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("timed out waiting for WebSocket message")),
      10_000,
    );
    const receive = (frame: WebSocket.RawData) => {
      const message = JSON.parse(frame.toString()) as { type: string };
      if (!predicate(message)) return;
      clearTimeout(timeout);
      socket.off("message", receive);
      resolve(message);
    };
    socket.on("message", receive);
  });
}

/**
 * The fence the Host stamped on the frame being answered. Every frame in both
 * directions repeats it after authentication, so echoing the one that arrived
 * is exactly what a real Runner does.
 */
function runnerFence(message: RunnerConnectionFence): RunnerConnectionFence {
  return {
    bootId: message.bootId,
    connectionGeneration: message.connectionGeneration,
    connectionId: message.connectionId,
    connectionLeaseId: message.connectionLeaseId,
    runnerId: message.runnerId,
  };
}

/** Answers every AI-engine sign-in request with one state: by default, an idle Runner's. */
function respondToHarnessAuthentication(
  socket: WebSocket,
  state: { readonly status: "not-started" | "ready" } = { status: "not-started" },
): () => void {
  const receive = (frame: WebSocket.RawData) => {
    const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
    if (message.type !== "host.harness-authentication") return;
    const request = message.request;
    socket.send(
      JSON.stringify({
        ...runnerFence(message),
        driverKind: "harness" in request ? request.harness.driverKind : request.driverKind,
        harnessInstanceId: "harness" in request ? request.harness.id : request.harnessInstanceId,
        requestId: message.requestId,
        state,
        type: "runner.harness-authentication",
      }),
    );
  };
  socket.on("message", receive);
  return () => socket.off("message", receive);
}

function respondToHarnessInspections(
  socket: WebSocket,
  catalogFor: (
    harness: Extract<
      HostToRunnerMessage,
      { type: "host.reconcile-harnesses" }
    >["harnesses"][number],
  ) => Extract<
    import("@opensteer/protocol").RunnerOperationalMessage,
    { type: "runner.harness-catalog" }
  >["catalogs"][number],
  beforePublish?: () => Promise<void>,
): () => void {
  const receive = (frame: WebSocket.RawData) => {
    const message = JSON.parse(frame.toString()) as HostToRunnerMessage;
    if (message.type !== "host.inspect-harnesses" && message.type !== "host.reconcile-harnesses") {
      return;
    }
    const publish = () =>
      socket.send(
        JSON.stringify({
          ...runnerFence(message),
          catalogs: message.harnesses
            .filter(
              (harness) =>
                message.type !== "host.reconcile-harnesses" ||
                message.inspect === undefined ||
                message.inspect.includes(harness.id),
            )
            .map(catalogFor),
          requestId: message.requestId,
          type: "runner.harness-catalog",
        }),
      );
    if (beforePublish) void beforePublish().then(publish);
    else publish();
  };
  socket.on("message", receive);
  return () => socket.off("message", receive);
}

function readyCodexCatalog(
  harness: Extract<HostToRunnerMessage, { type: "host.reconcile-harnesses" }>["harnesses"][number],
) {
  return HarnessInstanceCatalogSchema.parse({
    continuationIdentity: {
      continuationKey: "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo",
      driverKind: harness.driverKind,
    },
    driverKind: harness.driverKind,
    harnessInstanceId: harness.id,
    models: [
      {
        displayName: "GPT-5.6 Sol",
        isDefault: true,
        modelId: "gpt-5.6-sol",
        options: [
          {
            defaultValue: "low",
            id: "effort",
            label: "Reasoning effort",
            type: "select",
            values: [
              { label: "Low", value: "low" },
              { label: "Medium", value: "medium" },
            ],
          },
        ],
        providerId: "openai",
      },
    ],
    status: "ready",
  });
}

async function openAuxiliarySocket(url: string): Promise<{
  readonly challenge: RunnerAuxiliaryChallenge;
  readonly socket: WebSocket;
}> {
  const socket = new WebSocket(url);
  const challenge = waitForMessage(
    socket,
    (message) => message.type === "host.auxiliary.challenge",
  );
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return { challenge: RunnerAuxiliaryChallengeSchema.parse(await challenge), socket };
}

function waitForClose(
  socket: WebSocket,
): Promise<{ readonly code: number; readonly reason: string }> {
  return new Promise((resolve) => {
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
  });
}

async function sealedLinkCompletion(
  origin: string,
  headers: Record<string, string>,
  account: {
    issuer: string;
    subject: import("@opensteer/control-plane-protocol").ControlPlaneAccountId;
  },
  challengeId: string,
  completionGrant: string,
  hostCredential: string,
  linkGeneration: string,
) {
  const envelope = HostDescriptorSchema.parse(
    await jsonFetch(`${origin}/.well-known/opensteer`),
  ).authority;
  const response = await fetch(`${origin}/v1/personal-remote-access/account-link/proof`, {
    method: "POST",
    headers: {
      [hostApiVersionHeader]: String(hostApiVersion),
      ...Object.fromEntries(
        new Headers({
          ...headers,
          [hostApiVersionHeader]: String(hostApiVersion),
          "content-type": "application/json",
        }),
      ),
    },
    body: JSON.stringify({
      account,
      authorityEnvelope: envelope,
      challengeId,
      completionFormat: "sealed-v1",
      challengeCredential: `olc_${"a".repeat(43)}`,
      expiresAt: new Date(Date.now() + 120000).toISOString(),
    }),
  });
  expect(response.status).toBe(200);
  const proof = PersonalHostAccountLinkProofEnvelopeSchema.parse(await response.json());
  const metadata = CompletePersonalHostAccountLinkResponseSchema.omit({
    sealedCompletion: true,
  }).parse({
    challengeId,
    linkGeneration,
    resultExpiresAt: new Date(Date.now() + 3600000).toISOString(),
    schemaVersion: 2,
  });
  return {
    ...metadata,
    sealedCompletion: sealOAuthBrokerPayload(
      {
        completionGrant,
        hostCredential,
        linkGeneration,
        resultExpiresAt: metadata.resultExpiresAt,
      },
      proof.document.completionPublicKey,
      personalHostAccountLinkCompletionContext(
        proof.document.authority,
        metadata.challengeId,
        metadata.linkGeneration,
      ),
    ),
  };
}
