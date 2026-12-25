import { createHostTransport } from "@opensteer/runner-client";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseRunnerConfig } from "@opensteer/config";
import {
  createId,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  type EnvironmentId,
  type RunId,
  type RunnerId,
  type ThreadId,
} from "@opensteer/core";
import {
  HarnessRegistry,
  type HarnessAdapter,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { RunnerBootIdSchema, type RunnerCommand } from "@opensteer/protocol";
import {
  AgentHomeManager,
  ExecutionContainment,
  FileRunnerIdentityStore,
  loadAgentSkillBundle,
  prepareShellModule,
  providerContinuationIdentityProjector,
  ReconnectingHostConnection,
  RunnerRuntime,
} from "@opensteer/runner";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { vi } from "vitest";
import { z } from "zod";
import {
  nativeFsHelperBinary,
  type MachineAccessWireHost,
} from "../runtime/machine-access-protocol.test-support.js";

export interface StartedRunner {
  readonly runtime: RunnerRuntime;
  /** Every command the Host sent this Runner, in order. */
  readonly commands: RunnerCommand[];
  /** What its engine was started with, one per Run. */
  readonly contexts: HarnessSessionContext[];
  /** Its engine's conversations, one per Run: a new one, or one it had carried on. */
  readonly conversations: EngineConversation[];
  disconnect(): void;
  stop(): Promise<void>;
}

export interface EngineConversation {
  readonly reference: string;
  readonly resumed: boolean;
}

export async function startRunner(
  host: Pick<MachineAccessWireHost, "origin">,
  input: {
    readonly dataDirectory: string;
    readonly environmentId: EnvironmentId;
    readonly kind: "main" | "local";
    readonly machineAccess?: boolean;
    readonly name: string;
    readonly onExecute?: (context: HarnessSessionContext) => Promise<void>;
    readonly runnerId: RunnerId;
    readonly shell?: boolean;
    /** As on a Linux workspace, whose folder outlives its key. */
    readonly storesOutliveKey?: boolean;
    readonly token: string;
  },
): Promise<StartedRunner> {
  await mkdir(input.dataDirectory, { recursive: true });
  const contexts: HarnessSessionContext[] = [];
  const conversations: EngineConversation[] = [];
  const commands: RunnerCommand[] = [];
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const harnesses = new HarnessRegistry();
  harnesses.registerDriver(recordingDriver(contexts, input.onExecute, conversations));
  const containment = new ExecutionContainment({ bootId, dataDirectory: input.dataDirectory });
  const earlierBoots = await containment.reapEarlierBoots();
  const identityStore = new FileRunnerIdentityStore({
    dataDirectory: input.dataDirectory,
    environmentId: input.environmentId,
    runnerId: input.runnerId,
  });
  const identity = await identityStore.loadOrCreate();
  const runtime = new RunnerRuntime({
    agentHome: new AgentHomeManager(input.runnerId, input.dataDirectory),
    agentSkills: await loadAgentSkillBundle(resolve("apps/runner/agent-skills")),
    bootId,
    browserHarnessExecutable: resolve("apps/runner/browser-harness/browser-harness.mjs"),
    containment,
    dataDirectory: input.dataDirectory,
    deploymentShape: { kind: "personal" },
    environmentId: input.environmentId,
    harnesses,
    hostTransport: createHostTransport({ hostOrigin: host.origin, mode: "development" }),
    ...(input.machineAccess
      ? {
          machineAccess: {
            helperBinary: nativeFsHelperBinary,
          },
        }
      : {}),
    maxConcurrentTriggerPrograms: 1,
    mode: "development",
    nativeFsHelperBinary,
    nodeExecutable: process.execPath,
    privateStateDirectory: join(input.dataDirectory, "private", "harness-state"),
    projectContinuationIdentity: providerContinuationIdentityProjector(identity.privateKey),
    storesOutliveKey: input.storesOutliveKey === true,
  });
  const handleCommand = runtime.handleCommand.bind(runtime);
  vi.spyOn(runtime, "handleCommand").mockImplementation(async (command, sink) => {
    commands.push(command);
    return handleCommand(command, sink);
  });
  const shellModule = input.shell
    ? await prepareShellModule({
        dataDirectory: input.dataDirectory,
        helperBinary: nativeFsHelperBinary,
      })
    : undefined;
  const config = parseRunnerConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_HOST_URL: host.origin.origin,
    OPENSTEER_ENVIRONMENT_ID: input.environmentId,
    OPENSTEER_RUNNER_ID: input.runnerId,
    OPENSTEER_RUNNER_DATA_DIR: input.dataDirectory,
    OPENSTEER_RUNNER_ENROLLMENT_TOKEN: input.token,
    OPENSTEER_RUNNER_KIND: input.kind,
    OPENSTEER_RUNNER_MODULES: input.shell ? "agents,shell" : "agents",
    OPENSTEER_RUNNER_NAME: input.name,
  });
  const stop = new AbortController();
  const connection = new ReconnectingHostConnection({
    agents: {
      earlierBootsContained: earlierBoots === "proven",
      runFileOptions: { dataDirectory: input.dataDirectory, helperBinary: nativeFsHelperBinary },
      runtime,
    },
    bootId,
    config,
    identity,
    identityStore,
    logger: { error: () => undefined, info: () => undefined },
    runtimeVersion: "integration-away-workspace",
    ...(shellModule ? { shellModule } : {}),
  });
  const running = connection.run(stop.signal);
  return {
    commands,
    contexts,
    conversations,
    runtime,
    disconnect: () => connection.close(),
    stop: async () => {
      stop.abort(new Error("test done"));
      await withTimeout(running, 5_000, {
        timeoutError: () => new Error("Runner did not stop in time"),
      }).catch(() => undefined);
      await runtime.close().catch(() => undefined);
    },
  };
}

/** An engine that answers each message and records what its session was started with. */
export function recordingDriver(
  contexts: HarnessSessionContext[],
  onExecute?: (context: HarnessSessionContext) => Promise<void>,
  conversations: EngineConversation[] = [],
  /** Who is signed in to each of its accounts. */
  accountLabel?: string,
): HarnessDriver {
  const kind = HarnessIdSchema.parse("native");
  const capabilities = {
    approvals: false,
    attachments: false,
    interruption: true,
    mcpImageContent: false,
    resume: false,
    steering: false,
    toolCalls: false,
    userInput: false,
  };
  const session = (context: HarnessSessionContext, resumed?: string): HarnessSession => {
    contexts.push(context);
    const providerSessionReference = resumed ?? `ref_${randomUUID()}`;
    conversations.push({ reference: providerSessionReference, resumed: resumed !== undefined });
    const executed = Promise.withResolvers<string>();
    const finished = Promise.withResolvers<void>();
    const events: AsyncIterable<HarnessEvent> = (async function* () {
      const text = await executed.promise;
      yield { data: { status: "running" }, type: "run.started" };
      try {
        if (onExecute) await onExecute(context);
        yield {
          data: {
            content: [{ text: `Done on the laptop: ${text}`, type: "text" }],
            messageId: createId("message"),
          },
          type: "assistant.message",
        };
        yield { data: { status: "completed" }, type: "run.completed" };
      } finally {
        finished.resolve();
      }
    })() as AsyncIterable<HarnessEvent>;
    return {
      events,
      execute: async (input: { readonly inputs: readonly { readonly content: unknown }[] }) => {
        const part = (input.inputs[0]?.content as readonly { text?: string }[] | undefined)?.[0];
        executed.resolve(part?.text ?? "");
        await finished.promise;
      },
      interrupt: async () => {
        executed.resolve("");
        finished.resolve();
      },
      providerSessionReference,
      resolveRequest: async () => undefined,
      stop: async () => {
        executed.resolve("");
        finished.resolve();
      },
    } as unknown as HarnessSession;
  };
  return {
    accessModes: ["full-access"],
    capabilities,
    configSchema: z.object({}),
    create: async ({ instanceId }): Promise<HarnessAdapter> =>
      ({
        capabilities,
        close: async () => undefined,
        instanceId,
        resumeSession: async (reference: string, context: HarnessSessionContext) =>
          session(context, reference),
        startSession: async (context: HarnessSessionContext) => session(context),
      }) as unknown as HarnessAdapter,
    inspect: async () => ({
      ...(accountLabel
        ? {
            connections: [
              { accountLabel, connectionSlot: "primary", label: "Native", status: "connected" },
            ],
          }
        : {}),
      models: [
        {
          displayName: "Test Model",
          isDefault: true,
          modelId: ModelIdSchema.parse("test-model"),
          options: [],
          providerId: ModelProviderIdSchema.parse("native"),
        },
      ],
      status: "ready",
    }),
    kind,
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: "Native",
        quota: "none",
        sourceId: "native",
        stateKinds: ["isolated"],
      },
    ],
  };
}

/** Creates a task on `environmentId` once its engine is ready, as the person's app does. */
export async function createTask(
  host: MachineAccessWireHost,
  environmentId: EnvironmentId,
  title: string,
): Promise<ThreadId> {
  const harnessInstanceId = await vi.waitFor(
    async () => {
      const harness = (
        await host.store.listHarnessInstances({ environmentIds: [environmentId] })
      ).find((row) => row.driverKind === "native");
      const catalog = harness
        ? await host.store.getHarnessCatalog(environmentId, harness.id)
        : null;
      if (!harness || catalog?.status !== "ready") throw new Error(`${title}: engine not ready`);
      return harness.id;
    },
    { timeout: 20_000 },
  );
  return (
    await host.store.createThread({
      createdBy: host.ownerId,
      environmentId,
      harnessInstanceId,
      idempotencyKey: `task-${title}`,
      modelSelection: {
        modelId: ModelIdSchema.parse("test-model"),
        options: {},
        providerId: ModelProviderIdSchema.parse("native"),
      },
      title,
    })
  ).thread.id;
}

/** Sends one message; returns its Run. */
export async function send(
  host: MachineAccessWireHost,
  threadId: ThreadId,
  text: string,
): Promise<RunId> {
  const sent = await host.api["commands.dispatch"]({
    content: [{ text, type: "text" }],
    delivery: "queue",
    idempotencyKey: randomUUID(),
    threadId,
    type: "thread.sendMessage",
  });
  if (!sent.ok || sent.data.type !== "thread.sendMessage")
    throw new Error(`Send failed: ${JSON.stringify(sent)}`);
  const runId = sent.data.run?.id;
  if (!runId) throw new Error("No Run was queued");
  return runId;
}
