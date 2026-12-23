import { transcriptRuns, describeTranscriptRun } from "./execution-changes.js";
import { readTranscriptItem } from "./personal-sync-store.js";
import { readTranscriptPage } from "./personal-sync-store.js";
import { jsonValue } from "./store-primitives.js";
import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";

import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  recordTestDatabaseSetup,
} from "./test-database.test-support.js";
import { pauseAfterLock } from "./lock-race.test-support.js";
import { createHash, randomUUID } from "node:crypto";
import {
  HarnessIdSchema,
  ModelSelectionSchema,
  PendingRequestSchema,
  ThreadAccessModeSchema,
  createId,
  type EnvironmentId,
  type MessageId,
  type RunnerId,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  type PendingAgentEvent,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { describe, expect, it as baseIt } from "vitest";
import { createDatabase, OpensteerStore } from "./index.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { AttachmentStore } from "./attachment-store.js";
import { refuseSteer } from "./command-store.js";
import { connectionAttempts } from "./connection-disconnect.js";
import { enqueueNodeStop } from "./node-control.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});
const continuationIdentity = {
  continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
  driverKind: HarnessIdSchema.parse("native"),
} as const;
integration.sequential("thread input queue promotion", () => {
  async function createTestFixture() {
    const clone = await cloneTestDatabase("host");
    const databaseUrl = clone.url;
    const { database } = await ownTestDatabaseProducer(databaseUrl, async () => {
      const database = createDatabase({
        applicationName: "opensteer-thread-input-queue-test",
        connectionString: databaseUrl,
        maxConnections: 4,
      });
      return {
        database,
        close: () => database.destroy(),
      };
    });
    const store = new OpensteerStore(database, {});
    const attachments = new AttachmentStore(database);
    async function fixture(
      suffix: string,
      options?: {
        readonly capabilities?: RunnerDescriptor["capabilities"];
        readonly phase?: "queued" | "starting-unbound" | "starting-bound" | "running";
        readonly purpose?: "task" | "voice";
        readonly steering?: boolean;
      },
    ) {
      const phase = options?.phase ?? "running";
      const personal = await personalFixtureOwner(database, databaseUrl);
      const { userId: ownerId, runnerId, environmentId } = personal;
      await enrollRunner({
        ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
        environmentId,
        runnerId,
        ...(options?.steering !== undefined ? { steering: options.steering } : {}),
        suffix,
        userId: ownerId,
      });
      const harness = await store.createHarnessInstance({
        config: {
          model: "test",
        },
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Native",
        stateKind: "isolated",
      });
      await store.recordHarnessCatalogs({
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            continuationIdentity,
            driverKind: "native",
            harnessInstanceId: harness.id,
            models: [
              {
                displayName: "GPT-5.6 Sol",
                isDefault: true,
                modelId: modelSelection.modelId,
                options: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    type: "select",
                    defaultValue: "low",
                    values: [
                      { value: "low", label: "Low" },
                      { value: "high", label: "High" },
                    ],
                  },
                ],
                providerId: modelSelection.providerId,
              },
            ],
            status: "ready",
          }),
        ],
        environmentId,
        expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
      });
      const userId = ownerId;
      const { thread } = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: `thread-${suffix}`,
        modelSelection,
        ...(options?.purpose ? { purpose: options.purpose } : {}),
        title: `Thread ${suffix}`,
      });
      const initial = await store.enqueueThreadInput({
        content: [
          {
            text: "Start work",
            type: "text",
          },
        ],
        idempotencyKey: `${suffix}-initial`,
        policy: "queue",
        requestedBy: userId,
        source: {
          kind: "human",
        },
        threadId: thread.id,
      });
      if (!initial.command || !initial.run) throw new Error("Expected initial Run");
      const runnerBootId = `boot-${suffix}`;
      let bindingGeneration = 0;
      if (phase !== "queued") {
        await store.claimCommand(initial.command.id, `${suffix}-dispatcher`);
      }
      if (phase === "starting-bound" || phase === "running") {
        const binding = await store.acquireExecutionBinding({
          bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
          continuationIdentity,
          harnessInstanceId: harness.id,
          leaseTokenHash: `${suffix}-lease`,
          runnerBootId,
          runnerId,
          runId: initial.run.id,
          threadId: thread.id,
        });
        bindingGeneration = binding.bindingGeneration;
        // An engine names its conversation before it starts answering.
        if (phase === "running")
          await store.bindProviderSession({
            bindingGeneration,
            harnessInstanceId: harness.id,
            providerSessionId: binding.providerSessionId,
            providerSessionReference: `${suffix}-native`,
            runId: initial.run.id,
            runnerBootId,
            runnerId,
            threadId: thread.id,
          });
      }
      if (phase === "running") {
        await store.commitRunnerEvent({
          environmentId,
          event: pendingEvent({
            bindingGeneration,
            data: {
              status: "running",
            },
            environmentId,
            ordinal: 0,
            runId: initial.run.id,
            threadId: thread.id,
            type: "run.started",
          }),
          runnerBootId,
          runnerId,
        });
      }
      return {
        bindingGeneration,
        environmentId,
        harness,
        initial,
        ownerId,
        runnerBootId,
        runnerId,
        thread,
        userId,
      };
    }
    async function queued(
      f: Awaited<ReturnType<typeof fixture>>,
      suffix: string,
      clientSessionId?: string,
    ) {
      return store.enqueueThreadInput({
        content: [
          {
            text: `Queued ${suffix}`,
            type: "text",
          },
        ],
        idempotencyKey: `send-${suffix}`,
        policy: "queue",
        requestedBy: f.userId,
        source: {
          kind: "human",
          ...(clientSessionId ? { clientSessionId } : {}),
        },
        threadId: f.thread.id,
      });
    }
    function move(
      f: Awaited<ReturnType<typeof fixture>>,
      messageId: string,
      beforeMessageId: string | null,
      idempotencyKey: string,
    ) {
      return store.moveThreadInput({
        beforeMessageId: beforeMessageId as MessageId | null,
        idempotencyKey,
        messageId: messageId as MessageId,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
    }
    async function order(f: Awaited<ReturnType<typeof fixture>>) {
      const view = await store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      return view.items.map(({ message }) => message.id);
    }
    async function complete(f: Awaited<ReturnType<typeof fixture>>, ordinal: number) {
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data: {
            status: "completed",
          },
          environmentId: f.environmentId,
          ordinal,
          runId: f.initial.run!.id,
          threadId: f.thread.id,
          type: "run.completed",
        }),
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
      });
    }
    async function assistantReply(f: Awaited<ReturnType<typeof fixture>>, ordinal: number) {
      const messageId = createId("message");
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data: {
            content: [
              {
                text: "Working on it",
                type: "text",
              },
            ],
            messageId,
          },
          environmentId: f.environmentId,
          ordinal,
          runId: f.initial.run!.id,
          threadId: f.thread.id,
          type: "assistant.message",
        }),
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
      });
      return messageId;
    }
    async function queuedRunSeed(f: Awaited<ReturnType<typeof fixture>>) {
      const run = await database
        .selectFrom("runs")
        .select("seedInputId")
        .where("threadId", "=", f.thread.id)
        .where("status", "=", "queued")
        .executeTakeFirst();
      return run?.seedInputId ?? null;
    }
    async function messageSequences(f: Awaited<ReturnType<typeof fixture>>) {
      return database
        .selectFrom("messages")
        .select(["id", "sequence"])
        .where("threadId", "=", f.thread.id)
        .orderBy("sequence", "asc")
        .execute();
    }
    async function threadItems(f: Awaited<ReturnType<typeof fixture>>) {
      const page = await readTranscriptPage(database, {
        viewerId: f.userId,
        scope: { kind: "thread", threadId: f.thread.id },
      });
      if (page.kind !== "page") throw new Error("Expected thread page");
      return page.items;
    }
    async function enrollRunner(input: {
      capabilities?: RunnerDescriptor["capabilities"];
      environmentId: EnvironmentId;
      runnerId: RunnerId;
      steering?: boolean;
      suffix: string;
      userId: UserId;
    }) {
      const descriptor: RunnerDescriptor = {
        bootId: `rbt_${randomUUID()}` as RunnerDescriptor["bootId"],
        capabilities: input.capabilities ?? ["filesystem"],
        name: "Main runner",
        runnerId: input.runnerId,
        runnerKind: "main",
        runtimeVersion: "test",
        modules: {
          agents: {
            environmentIds: [input.environmentId],
            harnessDrivers: [
              {
                accessModes: ThreadAccessModeSchema.options,
                driverKind: HarnessIdSchema.parse("native"),
                readiness: "configured",
                steering: input.steering ?? true,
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
              },
            ],
          },
        },
      };
      await database
        .updateTable("runners")
        .set({
          capabilities: jsonValue(descriptor.capabilities),
          moduleDescriptors: descriptor.modules,
        })
        .where("id", "=", input.runnerId)
        .execute();
    }
    return Object.freeze({
      database,
      store,
      attachments,
      fixture,
      queued,
      move,
      order,
      complete,
      assistantReply,
      queuedRunSeed,
      messageSequences,
      threadItems,
      enrollRunner,
      databaseUrl,
    });
  }
  type StoreFixture = Awaited<ReturnType<typeof createTestFixture>>;
  const it = baseIt.extend<{
    storeFixture: StoreFixture;
  }>({
    storeFixture: async ({ task }, use) => {
      const started = performance.now();
      const fixture = await createTestFixture();
      recordTestDatabaseSetup(task, started);
      await use(fixture);
    },
  });

  describe("a task's choice applies from its next Run", () => {
    const otherLogin = {
      continuationKey: "runner:v1:Zm9yLWFub3RoZXItbG9naW4tb24tdGhpcy1jb21wdXQ",
      driverKind: HarnessIdSchema.parse("native"),
    } as const;
    /** Another account on the fixture's computer, signed in as `identity`. */
    async function account(
      { store }: StoreFixture,
      f: { readonly environmentId: EnvironmentId },
      name: string,
      identity: typeof continuationIdentity | typeof otherLogin,
    ) {
      const harness = await store.createHarnessInstance({
        config: { model: "test" },
        driverKind: HarnessIdSchema.parse("native"),
        environmentId: f.environmentId,
        name,
        stateKind: "isolated",
      });
      await store.recordHarnessCatalogs({
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            continuationIdentity: identity,
            driverKind: "native",
            harnessInstanceId: harness.id,
            models: [
              {
                displayName: "GPT-5.6 Sol",
                isDefault: true,
                modelId: modelSelection.modelId,
                options: [],
                providerId: modelSelection.providerId,
              },
            ],
            status: "ready",
          }),
        ],
        environmentId: f.environmentId,
        expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
      });
      return harness;
    }
    function sessions({ database }: StoreFixture, threadId: ThreadId) {
      return database
        .selectFrom("providerSessions")
        .select(["id", "active", "harnessInstanceId", "providerSessionReference"])
        .where("threadId", "=", threadId)
        .orderBy("createdAt")
        .orderBy("id")
        .execute();
    }
    /** Finishes the fixture's Run and starts the next one, as a dispatcher claims it. */
    async function startNext(
      { database, store, complete }: StoreFixture,
      f: Awaited<ReturnType<StoreFixture["fixture"]>>,
    ) {
      await complete(f, 1);
      const next = await database
        .selectFrom("commands")
        .innerJoin("runs", "runs.id", "commands.runId")
        .select(["commands.id as commandId", "runs.id as runId"])
        .where("runs.threadId", "=", f.thread.id)
        .where("runs.status", "=", "queued")
        .where("commands.type", "=", "run.execute")
        .executeTakeFirstOrThrow();
      await store.claimCommand(next.commandId, "next-dispatch");
      const run = await database
        .selectFrom("runs")
        .selectAll()
        .where("id", "=", next.runId)
        .executeTakeFirstOrThrow();
      const context = await store.loadRunDispatchContext(next.commandId);
      return { run, context, commandId: next.commandId };
    }

    it("edits a waiting pick with a ready upload and keeps it on a second edit", async ({
      storeFixture,
    }) => {
      const { store, fixture, attachments } = storeFixture;
      const f = await fixture("edit-upload");
      const execution = { harnessInstanceId: f.harness.id, modelSelection };
      const target = { threadId: f.thread.id, requestedBy: f.userId };
      const sent = await store.enqueueThreadInput({
        ...target,
        execution,
        source: { kind: "human" },
        policy: "queue",
        content: [{ type: "text", text: "waiting" }],
        idempotencyKey: "edit-original",
      });
      const reserved = await attachments.reserve({
        idempotencyKey: "upload-claim",
        mediaType: "text/plain",
        name: "notes.txt",
        sizeBytes: 5,
        uploaderId: f.userId,
      });
      await attachments.complete({
        attachmentId: reserved.id,
        install: async () => undefined,
        sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
        uploaderId: f.userId,
      });
      const content = [
        {
          artifactId: reserved.id,
          mediaType: "text/plain",
          name: "notes.txt",
          sizeBytes: 5,
          type: "artifact" as const,
        },
      ];

      for (const expectedRevision of [0, 1])
        await store.editThreadInput({
          ...target,
          messageId: sent.message.id,
          expectedRevision,
          sessionId: createId("authSession"),
          deviceLabel: "Phone",
          content: [...content, { type: "text", text: String(expectedRevision) }],
          idempotencyKey: "edit" + expectedRevision,
        });
      expect((await attachments.get(reserved.id))?.messageId).toBe(sent.message.id);
      expect((await store.getThreadInputQueue(target)).items[0]?.input.execution).toEqual(
        execution,
      );
    });
    it("auto declines the engine approval and parks a native steer until the answer lands", async ({
      storeFixture,
    }) => {
      const { store, fixture, database } = storeFixture;
      const f = await fixture("approval-auto");
      const runId = f.initial.run!.id;
      const request = PendingRequestSchema.parse({
        callId: "call-parked-steer",
        cancellationReason: null,
        createdAt: new Date().toISOString(),
        id: createId("request"),
        kind: "harness.approval",
        mode: "live",
        originatingOccurrenceId: null,
        originatingRunId: runId,
        originatingThreadId: f.thread.id,
        payload: { kind: "harness.approval" },
        presentation: {
          detail: "Confirm action",
          kind: "choice",
          options: [
            { hint: "reject-once", id: "no", label: "No" },
            { hint: "confirm", id: "yes", label: "Yes" },
          ],
          title: "Continue?",
        },
        requestedBy: f.userId,
        requiredActor: "requester",
        resolvedAt: null,
        resolvedBy: null,
        response: null,
        status: "pending",
      });
      for (const ordinal of [1, 2]) {
        await store.commitRunnerEvent({
          environmentId: f.environmentId,
          event: pendingEvent({
            bindingGeneration: f.bindingGeneration,
            data: {
              request:
                ordinal === 1 ? request : { ...request, callId: "second", id: createId("request") },
            },
            environmentId: f.environmentId,
            ordinal,
            runId,
            threadId: f.thread.id,
            type: "request.opened",
          }),
          runnerBootId: f.runnerBootId,
          runnerId: f.runnerId,
        });
      }
      const sent = await store.enqueueThreadInput({
        threadId: f.thread.id,
        requestedBy: f.userId,
        policy: "auto",
        source: { kind: "human" },
        content: [{ type: "text", text: "instead" }],
        idempotencyKey: "instead",
        sealDecline: async (response) => {
          expect(response).toEqual({ kind: "choice", optionId: "no" });
          return { envelope: Buffer.from("sealed"), keyVersion: 1, requestFingerprint: "declined" };
        },
      });
      expect(sent.disposition).toBe("steering");
      expect(
        await database
          .selectFrom("commands")
          .select("id")
          .where("type", "=", "request.respond")
          .where("runId", "=", runId)
          .execute(),
      ).toHaveLength(2);
    });
    it.for(["approval-required", "full-access"] as const)(
      "leaves a Full access reply alone unless the agent writing has its mode: %s",
      async (accessMode, { storeFixture }) => {
        const { store, fixture, database } = storeFixture;
        const f = await fixture(`auto-agent-${accessMode}`);
        const connections = new AgentConnectionStore(database);
        const connection = await connections.create({
          userId: f.userId,
          label: "Agent",
          clientName: "Agent",
          accessMode,
          resource: "https://test-host.invalid/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000),
        });
        await connections.connect(connection.id, { accessHash: randomUUID() });
        await database
          .updateTable("threads")
          .set({ accessMode: "full-access", originConnectionId: connection.id })
          .where("id", "=", f.thread.id)
          .execute();
        await database
          .updateTable("runs")
          .set({ accessMode: "full-access", connectionId: connection.id })
          .where("threadId", "=", f.thread.id)
          .execute();
        const sent = await store.enqueueThreadInput({
          authority: {
            kind: "connection",
            connectionId: connection.id,
            userId: f.userId,
            accessMode,
          },
          content: [{ type: "text", text: "Also this" }],
          idempotencyKey: `auto-agent-${accessMode}`,
          policy: "auto",
          requestedBy: f.userId,
          source: { kind: "connection", connectionId: connection.id },
          threadId: f.thread.id,
        });
        expect(sent.disposition).toBe(accessMode === "full-access" ? "steering" : "pending");
      },
    );
    it("applies a change of effort only when the running engine takes the message", async ({
      storeFixture,
    }) => {
      const { store, fixture, database, queued } = storeFixture;
      const f = await fixture("auto-effort");
      const selection = { ...modelSelection, options: { effort: "high" } };
      const sent = await store.enqueueThreadInput({
        threadId: f.thread.id,
        requestedBy: f.userId,
        policy: "auto",
        source: { kind: "human" },
        execution: { harnessInstanceId: f.harness.id, modelSelection: selection },
        content: [{ type: "text", text: "Use more effort next time" }],
        idempotencyKey: "auto-effort",
      });
      const choice = async () =>
        (
          await database
            .selectFrom("threads")
            .select("modelSelection")
            .where("id", "=", f.thread.id)
            .executeTakeFirstOrThrow()
        ).modelSelection;
      expect(sent.disposition).toBe("steering");
      expect(await choice()).toEqual(modelSelection);
      await store.claimCommand(sent.command!.id, "effort-dispatch");
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          type: "message.injected",
          ordinal: 1,
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          threadId: f.thread.id,
          runId: f.initial.run!.id,
          data: { messageId: sent.message.id },
        }),
      });
      expect(await choice()).toEqual(selection);
      await queued(f, "with-effort");
      await storeFixture.complete(f, 2);
      const next = await database
        .selectFrom("commands")
        .select("id")
        .where("threadId", "=", f.thread.id)
        .where("type", "=", "run.execute")
        .where("status", "=", "pending")
        .executeTakeFirstOrThrow();
      await store.claimCommand(next.id, "after-effort");
      expect((await store.loadRunDispatchContext(next.id)).run.modelSelection).toEqual(selection);
    });
    it.for(["turn", "background"] as const)(
      "a model switch during %s only interrupts a reply",
      async (phase, { storeFixture }) => {
        const { store, database, fixture } = storeFixture;
        const f = await fixture("auto-model-" + phase);
        await database
          .updateTable("runs")
          .set({ phase, backgroundHoldsCompletion: true })
          .where("id", "=", f.initial.run!.id)
          .execute();
        const model = {
          ...modelSelection,
          modelId: ModelSelectionSchema.parse({ ...modelSelection, modelId: "next-model" }).modelId,
        };
        const target = { threadId: f.thread.id, requestedBy: f.userId };
        await store.enqueueThreadInput({
          ...target,
          policy: "auto",
          source: { kind: "human" },
          execution: { harnessInstanceId: f.harness.id, modelSelection: model },
          content: [{ type: "text", text: "Take over" }],
          idempotencyKey: "auto-model",
        });
        expect(
          await database
            .selectFrom("commands")
            .select("id")
            .where("type", "=", "run.interrupt")
            .where("runId", "=", f.initial.run!.id)
            .execute(),
        ).toHaveLength(phase === "turn" ? 1 : 0);
        expect((await store.getThreadInputQueue(target)).items[0]?.input.waitsFor).toBe(
          phase === "background" ? "background-work" : undefined,
        );
      },
    );
    it("auto switches engines only during the reply", async ({ storeFixture }) => {
      const { store, fixture, database } = storeFixture;
      const f = await fixture("auto-switch");
      const work = await account(storeFixture, f, "Other", otherLogin);
      const target = { requestedBy: f.userId, threadId: f.thread.id };
      const sent = await store.enqueueThreadInput({
        ...target,
        policy: "auto",
        source: { kind: "human" },
        execution: { harnessInstanceId: work.id, modelSelection },
        content: [{ type: "text", text: "switch" }],
        idempotencyKey: "switch",
      });
      expect(sent.disposition).toBe("pending");
      expect(
        await database
          .selectFrom("commands")
          .select("payload")
          .where("type", "=", "run.interrupt")
          .where("runId", "=", f.initial.run!.id)
          .execute(),
      ).toMatchObject([{ payload: { keepQueueRunning: true } }]);
    });
    it("resumes the latest interrupted reply only once, even after a lost acknowledgement", async ({
      storeFixture,
    }) => {
      const { store, fixture, database } = storeFixture;
      const f = await fixture("manual-resume");
      const runId = f.initial.run!.id;
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          threadId: f.thread.id,
          runId,
          ordinal: 1,
          type: "run.interrupted",
          data: { status: "interrupted" },
        }),
      });
      const request = {
        threadId: f.thread.id,
        runId,
        requestedBy: f.userId,
        idempotencyKey: "resume",
      };
      await store.resumeThreadInputQueue(request);
      await store.resumeThreadInputQueue(request);
      await expect(
        store.resumeThreadInputQueue({ ...request, idempotencyKey: "stale" }),
      ).rejects.toMatchObject({ code: "conflict" });
      const seeds = await database
        .selectFrom("threadInputs")
        .select("authoritySource")
        .where("threadId", "=", f.thread.id)
        .where("state", "=", "pending")
        .execute();
      expect(seeds).toMatchObject([
        { authoritySource: { cause: "manual-continuation", sourceRunId: runId } },
      ]);
    });
    it("creates one task and one seed across devices and rolls back a refused start", async ({
      storeFixture,
    }) => {
      const { fixture, store, database } = storeFixture;
      const f = await fixture("atomic-start");
      const execution = { harnessInstanceId: f.harness.id, modelSelection };
      const request = {
        createdBy: f.userId,
        idempotencyKey: "start",
        payload: { type: "thread.start" },
        message: {
          source: { kind: "human" as const },
          content: [{ type: "text" as const, text: "hello" }],
          execution,
        },
      };
      const creation = {
        ...execution,
        createdBy: f.userId,
        environmentId: f.environmentId,
        title: "hello",
        idempotencyKey: "start",
      };
      await expect(
        store.startThread({
          ...request,
          creation,
          message: {
            ...request.message,
            validateExecution: () => {
              throw new Error("refused");
            },
          },
        }),
      ).rejects.toThrow("refused");
      expect(
        await database.selectFrom("threads").select("id").where("title", "=", "hello").execute(),
      ).toHaveLength(0);
      const [a, b] = await Promise.all([
        store.startThread({ ...request, creation }),
        store.startThread({ ...request, creation }),
      ]);
      expect(a.thread.id).toBe(b.thread.id);
      expect(a.message.id).toBe(b.message.id);
      expect(a.wasDuplicate).not.toBe(b.wasDuplicate);
      const again = await store.startThread(request);
      expect(again.message.id).toBe(a.message.id);
      expect(again.wasDuplicate).toBe(true);
    });
    it("a person resumes a paused queue offline and replay after removal never interrupts twice", async ({
      storeFixture,
    }) => {
      const { store, fixture, database } = storeFixture;
      const f = await fixture("paused-offline");
      const work = await account(storeFixture, f, "Work", otherLogin);
      await database
        .updateTable("threads")
        .set({ inputQueuePaused: true, inputQueuePausedBy: f.userId })
        .where("id", "=", f.thread.id)
        .execute();
      await database
        .updateTable("runners")
        .set({ lastSeenAt: null })
        .where("id", "=", f.runnerId)
        .execute();
      const target = { threadId: f.thread.id, requestedBy: f.userId };
      const request = {
        ...target,
        source: { kind: "human" as const },
        policy: "auto" as const,
        content: [{ type: "text" as const, text: "When you're back" }],
        idempotencyKey: "offline",
        execution: { harnessInstanceId: work.id, modelSelection },
      };
      const sent = await store.enqueueThreadInput(request);
      expect(sent.disposition).toBe("pending");
      expect((await store.getThreadInputQueue(target)).items[0]?.input.execution).toEqual(
        request.execution,
      );
      await database
        .updateTable("runners")
        .set({ revokedAt: new Date() })
        .where("id", "=", f.runnerId)
        .execute();
      const replay = await store.enqueueThreadInput(request);
      expect(replay.wasDuplicate).toBe(true);
      expect(replay.message.id).toBe(sent.message.id);
      const fresh = await store.enqueueThreadInput({ ...request, idempotencyKey: "removed" });
      expect(fresh.input.cancelReason).toBe("computer-removed");
      expect(
        await database
          .selectFrom("commands")
          .select("id")
          .where("type", "=", "run.interrupt")
          .where("runId", "=", f.initial.run!.id)
          .execute(),
      ).toHaveLength(1);
    });
    it("keeps picks with reordered messages and replays before checking a changed catalog", async ({
      storeFixture,
    }) => {
      const { store, fixture, move, queued, database } = storeFixture;
      const f = await fixture("picked");
      const work = await account(storeFixture, f, "Work", otherLogin);
      const request = {
        threadId: f.thread.id,
        requestedBy: f.userId,
        source: { kind: "human" as const },
        content: [{ type: "text" as const, text: "work" }],
        policy: "queue" as const,
        idempotencyKey: "work",
        execution: { harnessInstanceId: work.id, modelSelection },
      };
      const [plain, picked] = await Promise.all([
        queued(f, "plain", "phone"),
        store.enqueueThreadInput(request),
      ]);
      const replay = await store.enqueueThreadInput({
        ...request,
        validateExecution: () => {
          throw new Error("catalog changed");
        },
      });
      expect(replay.message.id).toBe(picked.message.id);
      expect(replay.wasDuplicate).toBe(true);
      await move(f, picked.message.id, plain.message.id, "first");
      const target = { threadId: f.thread.id, requestedBy: f.userId };
      const waiting = await store.getThreadInputQueue(target);
      expect(waiting.items[0]).toMatchObject({
        canSteer: false,
        message: { id: picked.message.id },
      });
      expect(
        (
          await database
            .selectFrom("threads")
            .select("harnessInstanceId")
            .where("id", "=", f.thread.id)
            .executeTakeFirstOrThrow()
        ).harnessInstanceId,
      ).toBe(f.harness.id);
      const { run } = await startNext(storeFixture, f);
      expect(run.harnessInstanceId).toBe(work.id);
      expect(run.seedInputId).toBe(picked.message.id);
      expect((await store.getExecutionPreferences(f.userId)).history[0]?.harnessInstanceId).toBe(
        work.id,
      );
    });
    it("cancelling a pick leaves the next message on the original account", async ({
      storeFixture,
    }) => {
      const { store, fixture, queued } = storeFixture;
      const f = await fixture("cancel-pick");
      const work = await account(storeFixture, f, "Work", otherLogin);
      const target = { threadId: f.thread.id, requestedBy: f.userId };
      const picked = await store.enqueueThreadInput({
        ...target,
        source: { kind: "human" },
        content: [{ type: "text", text: "work" }],
        policy: "queue",
        idempotencyKey: "work",
        execution: { harnessInstanceId: work.id, modelSelection },
      });
      await queued(f, "plain");
      await store.cancelThreadInput({
        ...target,
        idempotencyKey: "cancel",
        messageId: picked.message.id,
      });
      expect((await startNext(storeFixture, f)).run.harnessInstanceId).toBe(f.harness.id);
    });
    it("keeps the reply in progress and its session while the choice changes, and a pick back loses nothing", async ({
      storeFixture,
    }) => {
      const { fixture, queued, store } = storeFixture;
      const f = await fixture("choice-back");
      const run = f.initial.run!;
      const work = await account(storeFixture, f, "Work", otherLogin);
      const target = { requestedBy: f.userId, threadId: f.thread.id };
      const before = await sessions(storeFixture, f.thread.id);
      const waiting = await queued(f, "waiting");
      const canSteer = async () =>
        (await store.getThreadInputQueue(target)).items.map((item) => item.canSteer);
      expect(await canSteer()).toEqual([true]);

      const toWork = {
        ...target,
        continuationIdentity: otherLogin,
        harnessInstanceId: work.id,
        idempotencyKey: "to-work",
        modelSelection,
      };
      const picked = await store.updateThreadExecutionSelection(toWork);
      expect(picked.thread).toMatchObject({
        harnessInstanceId: work.id,
        providerSessionId: run.providerSessionId,
        status: "running",
      });
      expect(await sessions(storeFixture, f.thread.id)).toEqual(before);
      // The person's message waits for the Run on their choice; it cannot join this one.
      expect(await canSteer()).toEqual([false]);
      await expect(
        store.steerThreadInput({
          ...target,
          expectedRunId: run.id,
          idempotencyKey: "steer-into-old",
          messageId: waiting.message.id,
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      const effort = { ...modelSelection, options: { effort: "high" } };
      await store.updateThreadExecutionSelection({
        ...target,
        continuationIdentity,
        harnessInstanceId: f.harness.id,
        idempotencyKey: "back-home",
        modelSelection,
      });
      expect(await canSteer()).toEqual([true]);
      await store.updateThreadExecutionSelection({
        ...target,
        continuationIdentity,
        harnessInstanceId: f.harness.id,
        idempotencyKey: "more-effort",
        modelSelection: effort,
      });
      expect(await canSteer()).toEqual([false]);

      const { run: next, context } = await startNext(storeFixture, f);
      expect(next).toMatchObject({
        harnessInstanceId: f.harness.id,
        modelSelection: effort,
        providerSessionId: run.providerSessionId,
        seedInputId: waiting.message.id,
      });
      expect(next.reportContext?.executionChange).toEqual({ kind: "model", effort: "High" });
      // The same native session continues, so nothing is handed over.
      expect(context.initialContext).toBeNull();
      expect(await sessions(storeFixture, f.thread.id)).toEqual(before);
    });

    it("freezes command tails, changes and errors with the conversation", async ({
      storeFixture,
    }) => {
      const { database, fixture, queued, store } = storeFixture;
      const f = await fixture("handoff-evidence");
      const work = await account(storeFixture, f, "Work", otherLogin);
      const tail = "🙂".repeat(2000);
      await database
        .insertInto("toolCalls")
        .values(
          [
            { kind: "edit" as const, paths: ["src/example.ts"] },
            ...Array.from({ length: 201 }, () => ({ kind: "command" as const, target: "pwd" })),
            { kind: "command" as const, target: "pnpm test" },
            { kind: "read" as const, result: { error: "Missing file" } },
          ].map((step, i) => ({
            id: "tc_evidence_" + i,
            threadId: f.thread.id,
            runId: f.initial.run!.id,
            attemptId: null,
            bindingGeneration: null,
            nodeId: null,
            callId: "call_" + i,
            origin: "host-harness" as const,
            tool: jsonValue({ namespace: "codex", name: "shell" }),
            integration: null,
            step: jsonValue({ ...step, effect: "write" }),
            arguments: jsonValue({}),
            argumentDigest: null,
            status: "completed" as const,
            output: jsonValue(
              "target" in step && step.target === "pnpm test"
                ? { exitCode: 1, text: "omitted" + tail }
                : { text: "" },
            ),
            isError: step.kind === "read" || ("target" in step && step.target === "pnpm test"),
            startedAt: new Date(),
            completedAt: new Date(Date.now() + i),
            completionOrder: String(i + 1),
          })),
        )
        .execute();
      await store.updateThreadExecutionSelection({
        continuationIdentity: otherLogin,
        harnessInstanceId: work.id,
        idempotencyKey: "handoff-with-evidence",
        modelSelection,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      await queued(f, "handoff");
      const { context, commandId } = await startNext(storeFixture, f);
      const records = context.initialContext!.messages;
      const parts = records.flatMap((message) => message.content);
      expect(parts).toContainEqual({ type: "text", text: "Changed files: src/example.ts" });
      expect(parts.slice(-2)).toEqual([
        { type: "text", text: "Command: pnpm test\nExit code: 1\n" + tail },
        { type: "text", text: "Error: Missing file" },
      ]);
      const subset = records.slice(-2);
      await store.finalizeRunInitialContext({
        commandId,
        messageIds: subset.map((message) => message.id),
      });
      expect((await store.loadRunDispatchContext(commandId)).initialContext?.messages).toEqual(
        subset,
      );
    });

    it("starts the next Run on another account with the conversation so far", async ({
      storeFixture,
    }) => {
      const { database, fixture, queued, store } = storeFixture;
      const f = await fixture("choice-move");
      const run = f.initial.run!;
      const work = await account(storeFixture, f, "Work", otherLogin);
      await store.updateThreadExecutionSelection({
        continuationIdentity: otherLogin,
        harnessInstanceId: work.id,
        idempotencyKey: "to-work",
        modelSelection,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      const waiting = await queued(f, "after-pick");
      expect(waiting.run).toBeNull();
      const { run: next, context, commandId } = await startNext(storeFixture, f);
      expect(next).toMatchObject({ harnessInstanceId: work.id, seedInputId: waiting.message.id });
      const handoff = {
        kind: "handoff",
        from: continuationIdentity.driverKind,
        to: otherLogin.driverKind,
      };
      expect(next.reportContext?.executionChange).toEqual(handoff);
      await expect(
        readTranscriptItem(database, {
          viewerId: f.userId,
          scope: { kind: "thread", threadId: f.thread.id },
          itemId: `run:${next.id}`,
        }),
      ).resolves.toMatchObject({
        kind: "item",
        item: { kind: "run", harnessInstanceId: work.id, executionChange: handoff },
      });
      await store.finalizeRunInitialContext({ commandId, messageIds: [f.initial.message.id] });
      const frozen = await transcriptRuns(database)
        .where("id", "=", next.id)
        .executeTakeFirstOrThrow();
      expect(describeTranscriptRun(frozen).executionChange).toEqual({
        ...handoff,
        messageCount: 1,
      });
      expect(next.providerSessionId).not.toBe(run.providerSessionId);
      expect(await sessions(storeFixture, f.thread.id)).toEqual([
        expect.objectContaining({ id: run.providerSessionId, active: false }),
        expect.objectContaining({
          id: next.providerSessionId,
          active: true,
          harnessInstanceId: work.id,
          providerSessionReference: null,
        }),
      ]);
      expect(context.initialContext?.messages.map(({ id }) => id)).toContain(f.initial.message.id);
      expect((await store.getThreadForOwner(f.thread.id, f.userId))?.providerSessionId).toBe(
        next.providerSessionId,
      );
      // The finished Run kept what it started with.
      expect(
        await database
          .selectFrom("runs")
          .select(["harnessInstanceId", "providerSessionId"])
          .where("id", "=", run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ harnessInstanceId: f.harness.id, providerSessionId: run.providerSessionId });
    });

    it("retains both driver labels if the target catalog disappears after selection", async ({
      storeFixture,
    }) => {
      const { fixture, queued, store } = storeFixture;
      const f = await fixture("no-new-identity");
      const target = await account(storeFixture, f, "Other", otherLogin);
      await store.updateThreadExecutionSelection({
        continuationIdentity: otherLogin,
        harnessInstanceId: target.id,
        idempotencyKey: "move-without-identity",
        modelSelection,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      await queued(f, "after-pick");
      await storeFixture.database
        .deleteFrom("harnessCatalogs")
        .where("harnessInstanceId", "=", target.id)
        .execute();
      const { run } = await startNext(storeFixture, f);
      expect(run.reportContext?.executionChange).toEqual({
        kind: "handoff",
        from: "native",
        to: "native",
      });
    });

    it.for([
      { moved: true, says: { kind: "handoff", from: "native", to: "native" } },
      { moved: false, says: undefined },
    ])(
      "after a Run whose engine never named its conversation, says an account changed only if it did (moved: $moved)",
      async ({ moved, says }, { storeFixture }) => {
        const { database, fixture, queued, store } = storeFixture;
        const f = await fixture("unnamed");
        await database
          .updateTable("providerSessions")
          .set({ providerSessionReference: null })
          .where("threadId", "=", f.thread.id)
          .execute();
        if (moved)
          await store.updateThreadExecutionSelection({
            continuationIdentity: otherLogin,
            harnessInstanceId: (await account(storeFixture, f, "Work", otherLogin)).id,
            idempotencyKey: "move",
            modelSelection,
            requestedBy: f.userId,
            threadId: f.thread.id,
          });
        await queued(f, "next");
        const { run, context } = await startNext(storeFixture, f);
        expect(run.providerSessionId).not.toBe(f.initial.run!.providerSessionId);
        expect(run.reportContext?.executionChange).toEqual(says);
        expect(context.initialContext?.messages.map(({ id }) => id)).toContain(
          f.initial.message.id,
        );
      },
    );

    it("moves the session to another account signed in to the same provider identity", async ({
      storeFixture,
    }) => {
      const { fixture, queued, store } = storeFixture;
      const f = await fixture("choice-rebind");
      const run = f.initial.run!;
      const copy = await account(storeFixture, f, "Same login", continuationIdentity);
      await store.updateThreadExecutionSelection({
        continuationIdentity,
        harnessInstanceId: copy.id,
        idempotencyKey: "to-copy",
        modelSelection,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      await queued(f, "after-pick");
      const { run: next, context } = await startNext(storeFixture, f);
      expect(next).toMatchObject({
        harnessInstanceId: copy.id,
        providerSessionId: run.providerSessionId,
      });
      expect(context.initialContext).toBeNull();
      expect(await sessions(storeFixture, f.thread.id)).toEqual([
        expect.objectContaining({
          id: run.providerSessionId,
          active: true,
          harnessInstanceId: copy.id,
        }),
      ]);
    });

    it("binds a Run that started before the choice changed, on what it started with", async ({
      storeFixture,
    }) => {
      const { fixture, store } = storeFixture;
      const f = await fixture("choice-bind", { phase: "starting-unbound" });
      const run = f.initial.run!;
      const work = await account(storeFixture, f, "Work", otherLogin);
      await store.updateThreadExecutionSelection({
        continuationIdentity: otherLogin,
        harnessInstanceId: work.id,
        idempotencyKey: "to-work",
        modelSelection,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity,
        harnessInstanceId: f.harness.id,
        leaseTokenHash: "choice-bind-lease",
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        runId: run.id,
        threadId: f.thread.id,
      });
      expect(binding.providerSessionId).toBe(run.providerSessionId);
      await expect(
        store.acquireExecutionBinding({
          bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
          continuationIdentity: otherLogin,
          harnessInstanceId: work.id,
          leaseTokenHash: "choice-bind-other",
          runnerBootId: f.runnerBootId,
          runnerId: f.runnerId,
          runId: run.id,
          threadId: f.thread.id,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    });

    it("starts a Run that waited to be claimed on the choice made while it waited", async ({
      storeFixture,
    }) => {
      const { database, fixture, store } = storeFixture;
      const f = await fixture("choice-queued", { phase: "queued" });
      const run = f.initial.run!;
      const work = await account(storeFixture, f, "Work", otherLogin);
      const effort = { ...modelSelection, options: { effort: "high" } };
      await store.updateThreadExecutionSelection({
        continuationIdentity: otherLogin,
        harnessInstanceId: work.id,
        idempotencyKey: "to-work",
        modelSelection: effort,
        requestedBy: f.userId,
        threadId: f.thread.id,
      });
      // A Run nobody has claimed follows the choice, so the person's messages may still join it.
      expect(
        (await store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }))
          .steerRunId,
      ).toBe(run.id);
      await store.claimCommand(f.initial.command!.id, "queued-dispatch");
      const started = await database
        .selectFrom("runs")
        .select(["harnessInstanceId", "modelSelection", "providerSessionId", "status"])
        .where("id", "=", run.id)
        .executeTakeFirstOrThrow();
      expect(started).toMatchObject({
        harnessInstanceId: work.id,
        modelSelection: effort,
        status: "starting",
      });
      expect(started.providerSessionId).not.toBe(run.providerSessionId);
      expect(await sessions(storeFixture, f.thread.id)).toEqual([
        expect.objectContaining({ id: run.providerSessionId, active: false }),
        expect.objectContaining({ id: started.providerSessionId, active: true }),
      ]);
    });
  });

  it("places the admitted seed while keeping a waiting message hidden and its preview bounded", async ({
    storeFixture: f,
  }) => {
    const { database, store, fixture } = f;
    const existing = await fixture("seed-fixture");
    const { thread } = await store.createThread({
      createdBy: existing.userId,
      environmentId: existing.environmentId,
      harnessInstanceId: existing.harness.id,
      idempotencyKey: "visible-seed-thread",
      modelSelection,
      title: "Visible seed",
    });
    const enqueue = (key: string, text: string) =>
      store.enqueueThreadInput({
        threadId: thread.id,
        requestedBy: existing.userId,
        source: { kind: "human" },
        policy: "queue",
        idempotencyKey: key,
        content: [{ type: "text", text }],
      });
    const seed = await enqueue("visible-seed-first", "First message");
    const waiting = await enqueue("visible-seed-second", '"q"'.repeat(1_000));
    const storedSeed = await database
      .selectFrom("runs")
      .select("seedInputId")
      .where("id", "=", seed.run!.id)
      .executeTakeFirstOrThrow();
    expect(storedSeed.seedInputId).toBe(seed.message.id);
    expect(waiting.run).toBeNull();
    const items = await database
      .selectFrom("transcriptItems")
      .select(["id", "visible", "position", "view"])
      .where("threadId", "=", thread.id)
      .execute();
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: seed.message.id,
          visible: true,
          position: expect.any(String),
          view: expect.objectContaining({ published: false }),
        }),
        expect.objectContaining({
          id: waiting.message.id,
          visible: false,
          position: null,
          view: expect.objectContaining({ published: false }),
        }),
      ]),
    );
    const queue = await store.getThreadInputQueue({
      requestedBy: existing.userId,
      threadId: thread.id,
    });
    expect(queue.items.map(({ message }) => message.id)).toEqual([waiting.message.id]);
    expect(queue.items[0]?.message.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(queue.items[0]))).toBeLessThanOrEqual(900);
    const head = await database
      .selectFrom("clientSyncState")
      .select("sequence")
      .executeTakeFirstOrThrow();
    expect(queue.revision).toBe(head.sequence);
    // The read says which cut it saw, so a reader can drop it after a newer repair.
    expect(queue.asOfSequence).toBe(head.sequence);
  });

  it("exposes stored personal send keys only to the person who sent them", async ({
    storeFixture: { fixture, queued, store, database },
  }) => {
    const first = await fixture("send-key-owner");
    const otherUserId = createId("user");
    const login = createId("authSession");
    const sent = await queued(first, "visible-key", login);
    const ids = [sent.message.id];
    expect(await store.personalMessageSendKeys(first.userId, login, ids)).toEqual(
      new Map([[sent.message.id, "send-visible-key"]]),
    );
    expect(await store.personalMessageSendKeys(otherUserId, login, ids)).toEqual(new Map());
    expect(await store.personalMessageSendKeys(first.userId, createId("authSession"), ids)).toEqual(
      new Map(),
    );
    await database
      .updateTable("messages")
      .set({ author: jsonValue({ ...sent.message.author, userId: otherUserId }) })
      .where("id", "=", sent.message.id)
      .execute();
    expect(await store.personalMessageSendKeys(first.userId, login, ids)).toEqual(new Map());
  });

  /** A call that has reached its Runner, so it can take input. */
  async function startedCall(
    storeFixture: StoreFixture,
    name: string,
    capabilities: readonly string[] = ["steer-answer-v1"],
  ) {
    const { fixture, store, database } = storeFixture;
    const f = await fixture(name);
    await database
      .updateTable("runners")
      .set({
        capabilities: JSON.stringify(capabilities) as never,
      })
      .where("id", "=", f.runnerId)
      .execute();
    const input = {
      ownerId: f.ownerId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      sessionId: randomUUID(),
    };
    const call = await store.startVoiceCall(input);
    if (call.busy) throw new Error("Expected an idle Voice Thread");
    const emit = await startVoiceRun(storeFixture, f, call, name);
    return { call, emit, f, input };
  }
  async function startVoiceRun(
    { database, store }: StoreFixture,
    f: Awaited<ReturnType<StoreFixture["fixture"]>>,
    call: { runId: RunId; threadId: ThreadId },
    name: string,
  ) {
    const command = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", call.runId)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow();
    await store.claimCommand(command.id, `${name}-dispatcher`);
    const { bindingGeneration, providerSessionId } = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: `${name}-lease`,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId: call.runId,
      threadId: call.threadId,
    });
    await store.bindProviderSession({
      bindingGeneration,
      harnessInstanceId: f.harness.id,
      providerSessionId,
      providerSessionReference: `fixture:${call.threadId}`,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId: call.runId,
      threadId: call.threadId,
    });
    const emit = (
      ordinal: number,
      event: {
        type: string;
        data: unknown;
      },
    ) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        event: pendingEvent({
          bindingGeneration,
          environmentId: f.environmentId,
          ordinal,
          runId: call.runId,
          threadId: call.threadId,
          ...event,
        } as never),
      });
    await emit(0, {
      type: "run.started",
      data: {
        status: "running",
      },
    });
    return emit;
  }
  it("keeps one permanent Voice Thread: a new call waits for the last to end, then reuses it", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const {
      call,

      input,
    } = await startedCall(storeFixture, "voice-permanent");
    expect(await store.startVoiceCall(input)).toMatchObject({
      busy: false,
      runId: call.runId,
      threadId: call.threadId,
    });
    const next = {
      ...input,
      sessionId: randomUUID(),
    };
    expect(await store.startVoiceCall(next)).toMatchObject({
      busy: true,
    });
    expect(
      await database
        .selectFrom("commands")
        .select("type")
        .where("runId", "=", call.runId)
        .where("type", "=", "run.interrupt")
        .execute(),
    ).toHaveLength(1);
    await database
      .updateTable("runs")
      .set({
        status: "interrupted",
      })
      .where("id", "=", call.runId)
      .execute();
    const second = await store.startVoiceCall(next);
    if (second.busy) throw new Error("Expected the Thread to be free");
    expect(second.threadId).toBe(call.threadId);
    expect(second.runId).not.toBe(call.runId);
    expect(
      await database
        .selectFrom("threads")
        .select(["threads.status", "threads.purpose", "threads.parentThreadId"])
        .where("threads.id", "=", call.threadId)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      parentThreadId: null,
      purpose: "voice",
    });
    expect(
      await database
        .selectFrom("personalSettings")
        .select("voiceThreadId")
        .executeTakeFirstOrThrow(),
    ).toEqual({ voiceThreadId: call.threadId });
  });
  it.for([
    {
      name: "voice-terra",
      models: ["gpt-6.1-sol", "gpt-6.1-terra"],
      expected: "gpt-6.1-terra",
    },
    {
      name: "voice-default",
      models: ["gpt-6.1-sol"],
      expected: "gpt-6.1-sol",
    },
  ])(
    "starts the Voice Thread at low effort and Fast on $expected",
    async ({ expected, models, name }, { storeFixture }) => {
      const { fixture, store, database } = storeFixture;
      const speed = {
        defaultValue: "default",
        id: "speed",
        label: "Speed",
        type: "select" as const,
        values: ["default", "priority"].map((value) => ({
          label: value,
          value,
        })),
      };
      const effort = {
        defaultValue: "medium",
        id: "effort",
        label: "Effort",
        type: "select" as const,
        values: ["low", "medium", "high"].map((value) => ({
          label: value,
          value,
        })),
      };
      const f = await fixture(name);
      await store.recordHarnessCatalogs({
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            continuationIdentity,
            driverKind: "native",
            harnessInstanceId: f.harness.id,
            models: models.map((modelId, index) => ({
              displayName: modelId,
              isDefault: index === 0,
              modelId,
              options: [effort, speed],
              providerId: "openai",
            })),
            status: "ready",
          }),
        ],
        environmentId: f.environmentId,
        expectedRevisions: new Map([[f.harness.id, f.harness.runtimeRevision]]),
      });
      const { threadId } = await store.openVoiceThread({
        ownerId: f.ownerId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harness.id,
      });
      expect(
        await database
          .selectFrom("threads")
          .select("modelSelection")
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({
        modelSelection: {
          modelId: expected,
          options: {
            effort: "low",
            speed: "priority",
          },
        },
      });
    },
  );
  it("checks the new and saved access mode before replacing any call", async ({ storeFixture }) => {
    const { store, fixture } = storeFixture;
    const f = await fixture("voice-engine");
    const account = {
      ownerId: f.ownerId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
    };
    const catalog = await store.getHarnessCatalog(f.environmentId, f.harness.id);
    const execution = { accessModes: ["approval-required"] as const, models: catalog!.models };
    const unavailable = { reason: "voice-configuration-unavailable" };
    await expect(
      store.openVoiceThread({ ...account, accessMode: "auto", execution }),
    ).rejects.toMatchObject(unavailable);
    const { threadId } = await store.openVoiceThread({
      ...account,
      accessMode: "approval-required",
      execution,
    });
    const sessionId = randomUUID();
    const call = await store.startVoiceCall({ ...account, sessionId, execution });
    expect(call).toMatchObject({ busy: false, threadId });
    await expect(
      store.startVoiceCall({
        ...account,
        sessionId: randomUUID(),
        execution: { ...execution, accessModes: ["full-access"] },
      }),
    ).rejects.toMatchObject(unavailable);
    expect(await store.resolveVoiceCall(f.ownerId, sessionId)).toMatchObject({
      threadId,
      status: "queued",
    });
  });
  it("takes its next call on the account the Voice Thread moved to", async ({ storeFixture }) => {
    const { store, database } = storeFixture;
    const { call, f, input } = await startedCall(storeFixture, "voice-move");
    await database
      .updateTable("runs")
      .set({
        status: "interrupted",
      })
      .where("id", "=", call.runId)
      .execute();
    const next = await store.createHarnessInstance({
      config: {
        model: "test",
      },
      driverKind: HarnessIdSchema.parse("native"),
      environmentId: f.environmentId,
      name: "Second account",
      stateKind: "isolated",
    });
    const thread = await store.getThreadForOwner(call.threadId, f.ownerId);
    await store.updateThreadExecutionSelection({
      continuationIdentity: {
        ...continuationIdentity,
        continuationKey: "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
      },
      harnessInstanceId: next.id,
      idempotencyKey: "voice-move",
      modelSelection: thread!.modelSelection,
      requestedBy: f.ownerId,
      threadId: call.threadId,
    });
    expect(await store.openVoiceThread(input)).toMatchObject({
      threadId: call.threadId,
      harnessInstanceId: next.id,
    });
    await expect(
      store.startVoiceCall({
        ...input,
        sessionId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reason: "voice-account-unavailable",
    });
    expect(
      await store.startVoiceCall({
        ...input,
        harnessInstanceId: next.id,
        sessionId: randomUUID(),
      }),
    ).toMatchObject({
      busy: false,
      threadId: call.threadId,
    });
  });
  it("hands everything sent to the Voice Thread into a live call", async ({ storeFixture }) => {
    const { store, database } = storeFixture;
    const { call, f } = await startedCall(storeFixture, "voice-inbox");
    const sent = await store.enqueueThreadInput({
      threadId: call.threadId,
      requestedBy: f.ownerId,
      source: {
        cause: "assignment-result",
        kind: "platform",
        sourceRunId: call.runId,
      },
      content: [
        {
          type: "text",
          text: "A task finished.",
        },
      ],
      policy: "queue",
      idempotencyKey: "voice-news",
    });
    expect(sent.disposition).toBe("steering");
    expect(
      await database
        .selectFrom("commands")
        .select("type")
        .where("runId", "=", call.runId)
        .where("type", "=", "run.steer")
        .execute(),
    ).toHaveLength(1);
  });
  it("keeps an everything connection's input out of the owner's live voice Run", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { call, f } = await startedCall(storeFixture, "voice-connection-inbox");
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.ownerId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "https://test-host.invalid",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await connections.connect(connection.id, { accessHash: randomUUID() });
    const sent = await store.enqueueThreadInput({
      threadId: call.threadId,
      requestedBy: f.ownerId,
      idempotencyKey: "connected-voice-followup",
      source: { kind: "connection", connectionId: connection.id },
      policy: "queue",
      content: [{ type: "text", text: "Follow up from a connected agent" }],
    });
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["state", "runId", "connectionId"])
        .where("messageId", "=", sent.message.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      state: "pending",
      runId: null,
      connectionId: connection.id,
    });
    expect(
      await database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", call.runId)
        .where("type", "=", "run.steer")
        .execute(),
    ).toEqual([]);
  });
  it("keeps a result arriving at hang-up through redial, both queued and running", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { call, emit, f, input: first } = await startedCall(storeFixture, "voice-hang-up");
    await store.stopVoiceCall(f.ownerId, call.sessionId!);
    const late = await store.enqueueThreadInput({
      threadId: call.threadId,
      requestedBy: f.ownerId,
      source: {
        cause: "assignment-result",
        kind: "platform",
        sourceRunId: call.runId,
      },
      content: [
        {
          type: "text",
          text: "A task finished.",
        },
      ],
      policy: "queue",
      idempotencyKey: "voice-late",
    });
    await emit(1, {
      type: "run.interrupted",
      data: {
        status: "interrupted",
      },
    });
    const input = await database
      .selectFrom("threadInputs")
      .select("state")
      .where("messageId", "=", late.message.id)
      .executeTakeFirstOrThrow();
    expect(input.state).not.toBe("cancelled");
    const reply = await database
      .selectFrom("runs")
      .select(["id as runId", "threadId", "seedInputId", "voiceSessionId"])
      .where("threadId", "=", call.threadId)
      .where("status", "=", "queued")
      .executeTakeFirstOrThrow();
    expect(reply).toMatchObject({
      seedInputId: late.message.id,
      voiceSessionId: null,
    });
    const redial = { ...first, sessionId: randomUUID() };
    expect(await store.startVoiceCall(redial)).toMatchObject({ busy: true });
    const finish = await startVoiceRun(storeFixture, f, reply, "late-result");
    expect(await store.startVoiceCall(redial)).toMatchObject({ busy: true });
    expect(
      await database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", reply.runId)
        .where("type", "=", "run.interrupt")
        .execute(),
    ).toEqual([]);
    await finish(1, { type: "run.completed", data: { status: "completed" } });
    const next = await store.startVoiceCall(redial);
    expect(next).toMatchObject({ busy: false, threadId: call.threadId });
    expect(await store.startVoiceCall(redial)).toEqual(next);
    expect(
      await database
        .selectFrom("runs")
        .select(["status", "voiceSessionId"])
        .where("seedInputId", "=", late.message.id)
        .execute(),
    ).toEqual([{ status: "completed", voiceSessionId: null }]);
  });
  it("opens Requests from a call, and releases their answers while it runs", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    const { call, f } = await startedCall(storeFixture, "voice-request");
    const { request } = await store.requests.create({
      callId: "voice-durable",
      kind: "browser.access",
      mode: "durable",
      originatingRunId: call.runId,
      originatingThreadId: call.threadId,
      payload: {
        kind: "browser.access",
        reason: "Sign in",
        suggestion: {
          kind: "new",
          suggestedName: "Personal",
        },
      },
      presentation: {
        detail: "Sign in",
        kind: "external",
        subject: {
          id: call.threadId,
          kind: "task",
        },
        title: "Browser profile",
      },
      requestedBy: f.ownerId,
      requiredActor: "requester",
    });
    const { requests } = await store.requests.waitingOnUserPage({
      userId: f.ownerId,
      limit: 10,
    });
    expect(
      requests.find((item) => item.request.id === request.id)?.request.originatingThreadId,
    ).toBe(call.threadId);
  });
  it("delivers an answer on a call while another Request still waits", async ({ storeFixture }) => {
    const { store } = storeFixture;
    const { call, f } = await startedCall(storeFixture, "voice-answers");
    const ask = (callId: string) =>
      store.requests.create({
        callId,
        kind: "browser.access",
        mode: "durable",
        originatingRunId: call.runId,
        originatingThreadId: call.threadId,
        payload: {
          kind: "browser.access",
          reason: "Sign in",
          suggestion: {
            kind: "new",
            suggestedName: "Personal",
          },
        },
        presentation: {
          detail: "Sign in",
          kind: "external",
          subject: {
            id: call.threadId,
            kind: "task",
          },
          title: "Browser profile",
        },
        requestedBy: f.ownerId,
        requiredActor: "requester",
      });
    const answered = await ask("voice-answered");
    await ask("voice-unanswered");
    await store.requests.resolveBrowserRequest({
      expectedRevision: (await store.requests.revision(answered.request.id))!,
      requestId: answered.request.id,
      resolvedBy: f.ownerId,
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
    });
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([answered.request.id]);
  });
  it("delivers what the person said into the Thread as their own words", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { call, emit, f } = await startedCall(storeFixture, "voice-heard");
    const messageId = createId("message");
    await emit(1, {
      type: "voice.heard",
      data: {
        messageId,
        text: "Open Brex",
      },
    });
    const message = await database
      .selectFrom("messages")
      .select(["author", "content", "kind", "threadId"])
      .where("id", "=", messageId)
      .executeTakeFirstOrThrow();
    expect(message).toMatchObject({
      author: {
        kind: "human",
        userId: f.ownerId,
      },
      content: [
        {
          text: "Open Brex",
          type: "text",
        },
      ],
      kind: "input",
      threadId: call.threadId,
    });
    expect(store).toBeDefined();
  });
  it("lists a task the call started, and fails a lost call without restarting it", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { call, f, input } = await startedCall(storeFixture, "voice-lost");
    const delegated = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.ownerId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      idempotencyKey: "voice-task",
      modelSelection,
      origin: {
        kind: "run",
        parentRunId: call.runId,
        parentThreadId: call.threadId,
      },
      task: [
        {
          type: "text",
          text: "Compare flights",
        },
      ],
      title: "Compare flights",
    });
    expect(
      await database
        .selectFrom("threads")
        .select(["parentThreadId", "purpose"])
        .where("id", "=", delegated.thread.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      parentThreadId: null,
      purpose: "task",
    });
    expect(delegated.thread.listed).toBe(true);
    await database
      .updateTable("providerSessions")
      .set({
        leaseExpiresAt: new Date(Date.now() - 1_000),
      })
      .where("threadId", "=", call.threadId)
      .execute();
    await store.recoverRunsWithExpiredExecutionBindings();
    const runs = await database
      .selectFrom("runs")
      .select(["id", "status"])
      .where("threadId", "=", call.threadId)
      .execute();
    expect(runs).toEqual([
      {
        id: call.runId,
        status: "failed",
      },
    ]);
    const next = await store.startVoiceCall({
      ...input,
      sessionId: randomUUID(),
    });
    expect(next).toMatchObject({
      busy: false,
      threadId: call.threadId,
    });
  });
  it("keeps a file with its first message, replays that send exactly and takes the file again", async ({
    storeFixture,
  }) => {
    const { fixture, attachments, store } = storeFixture;
    const f = await fixture("attachment-claim");
    const reserved = await attachments.reserve({
      idempotencyKey: "upload-claim",
      mediaType: "text/plain",
      name: "notes.txt",
      sizeBytes: 5,
      uploaderId: f.userId,
    });
    await attachments.complete({
      attachmentId: reserved.id,
      install: async () => undefined,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      uploaderId: f.userId,
    });
    const content = [
      {
        artifactId: reserved.id,
        mediaType: "text/plain",
        name: "notes.txt",
        sizeBytes: 5,
        type: "artifact" as const,
      },
    ];
    const sent = await store.enqueueThreadInput({
      content,
      idempotencyKey: "send-claim",
      policy: "queue",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
    expect((await attachments.get(reserved.id))?.messageId).toBe(sent.message.id);
    expect((await attachments.get(reserved.id))?.threadId).toBe(f.thread.id);
    await expect(
      attachments.discard({
        attachmentId: reserved.id,
        uploaderId: f.userId,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const replay = await store.enqueueThreadInput({
      content,
      idempotencyKey: "send-claim",
      policy: "queue",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
    expect(replay.wasDuplicate).toBe(true);
    expect(replay.message.id).toBe(sent.message.id);
    const again = await store.enqueueThreadInput({
      content,
      idempotencyKey: "send-again",
      policy: "queue",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
    expect(again.message.id).not.toBe(sent.message.id);
    expect((await attachments.get(reserved.id))?.messageId).toBe(sent.message.id);
  });
  it("refuses unready, foreign and forged artifacts before durable admission", async ({
    storeFixture,
  }) => {
    const { fixture, attachments, store } = storeFixture;
    const f = await fixture("attachment-refusal");
    const reserved = await attachments.reserve({
      idempotencyKey: "upload-refusal",
      mediaType: "text/plain",
      name: "notes.txt",
      sizeBytes: 5,
      uploaderId: f.userId,
    });
    const content = [
      {
        artifactId: reserved.id,
        mediaType: "text/plain",
        name: "notes.txt",
        sizeBytes: 5,
        type: "artifact" as const,
      },
    ];
    const send = (
      parts: typeof content,
      source: Parameters<StoreFixture["store"]["enqueueThreadInput"]>[0]["source"],
    ) =>
      store.enqueueThreadInput({
        content: parts,
        idempotencyKey: `refuse-${Math.random()}`,
        policy: "queue",
        requestedBy: f.userId,
        source,
        threadId: f.thread.id,
      });
    await expect(
      send(content, {
        kind: "human",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await attachments.complete({
      attachmentId: reserved.id,
      install: async () => undefined,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      uploaderId: f.userId,
    });
    await expect(
      send(
        [
          {
            ...content[0]!,
            name: "spoofed.txt",
          },
        ],
        {
          kind: "human",
        },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      send(content, {
        kind: "agent",
        runId: f.initial.run!.id,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await attachments.get(reserved.id))?.messageId).toBeNull();
  });
  it("keeps pending queue attachments out of the active Run inventory", async ({
    storeFixture,
  }) => {
    const { fixture, attachments, store } = storeFixture;
    const f = await fixture("attachment-inventory");
    const reserved = await attachments.reserve({
      idempotencyKey: "upload-inventory",
      mediaType: "text/plain",
      name: "future.txt",
      sizeBytes: 5,
      uploaderId: f.userId,
    });
    await attachments.complete({
      attachmentId: reserved.id,
      install: async () => undefined,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      uploaderId: f.userId,
    });
    const queued = await store.enqueueThreadInput({
      content: [
        {
          artifactId: reserved.id,
          mediaType: "text/plain",
          name: "future.txt",
          sizeBytes: 5,
          type: "artifact",
        },
      ],
      idempotencyKey: "send-inventory",
      policy: "queue",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
    expect(queued.input.state).toBe("pending");
    expect(
      await attachments.listForRun({
        after: null,
        limit: 50,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
      }),
    ).toEqual([]);
    await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-inventory",
      messageId: queued.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(
      (
        await attachments.listForRun({
          after: null,
          limit: 50,
          runId: f.initial.run!.id,
          threadId: f.thread.id,
        })
      ).map((entry) => entry.id),
    ).toEqual([reserved.id]);
  });
  it("sends a withdrawn message's file again, and shows it to a Run only once a message with it was sent", async ({
    storeFixture,
  }) => {
    const { fixture, attachments, store } = storeFixture;
    const f = await fixture("attachment-edit");
    const reserved = await attachments.reserve({
      idempotencyKey: "upload-edit",
      mediaType: "text/plain",
      name: "draft.txt",
      sizeBytes: 5,
      uploaderId: f.userId,
    });
    await attachments.complete({
      attachmentId: reserved.id,
      install: async () => undefined,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      uploaderId: f.userId,
    });
    const content = [
      {
        artifactId: reserved.id,
        mediaType: "text/plain",
        name: "draft.txt",
        sizeBytes: 5,
        type: "artifact" as const,
      },
    ];
    const send = (idempotencyKey: string) =>
      store.enqueueThreadInput({
        content,
        idempotencyKey,
        policy: "queue",
        requestedBy: f.userId,
        source: {
          kind: "human",
        },
        threadId: f.thread.id,
      });
    const original = await send("original-edit-send");
    await store.cancelThreadInput({
      idempotencyKey: "withdraw-edit",
      messageId: original.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect((await send("edited-send")).message.id).not.toBe(original.message.id);
    expect((await send("original-edit-send")).message.id).toBe(original.message.id);
    expect(
      await attachments.listForRun({
        after: null,
        limit: 50,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
      }),
    ).toEqual([]);
  });
  it("keeps accepted input durable without creating a future Run and promotes the same message idempotently", async ({
    storeFixture,
  }) => {
    const { fixture, queued, database, store } = storeFixture;
    const f = await fixture("promote");
    const accepted = await queued(f, "promote");
    expect(accepted).toMatchObject({
      command: null,
      disposition: "pending",
      input: {
        state: "pending",
      },
      run: null,
    });
    expect(
      await database
        .selectFrom("runs")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .where("threadId", "=", f.thread.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      count: "1",
    });
    const view = await store.getThreadInputQueue({
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(view).toMatchObject({
      steerRunId: f.initial.run!.id,
      items: [
        {
          canCancel: true,
          canSteer: true,
          message: {
            id: accepted.message.id,
          },
        },
      ],
    });
    const promoted = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-promote",
      messageId: accepted.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(promoted).toMatchObject({
      disposition: "steering",
      message: {
        id: accepted.message.id,
      },
      wasDuplicate: false,
    });
    await expect(
      store.steerThreadInput({
        expectedRunId: f.initial.run!.id,
        idempotencyKey: "steer-promote",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      message: {
        id: accepted.message.id,
      },
      wasDuplicate: true,
    });
    await expect(queued(f, "promote")).resolves.toMatchObject({
      message: {
        id: accepted.message.id,
      },
      wasDuplicate: true,
    });
    expect(accepted.input.causalChainId).not.toBe(f.initial.input.causalChainId);
    if (!promoted.command) throw new Error("Expected steer command");
    const claimed = await store.claimCommand(promoted.command.id, "steer-ack-dispatcher");
    expect(claimed).toBeDefined();
    expect(claimed?.terminalFailure).toBeUndefined();
    await store.succeedCommand(promoted.command.id);
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["deliveredAt", "state"])
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      deliveredAt: expect.any(Date),
      state: "delivered",
    });
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [],
    });
  });
  it("refuses stale, unsupported, and paused promotion without consuming queued input", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("refuse");
    const accepted = await queued(f, "refuse");
    const request = {
      expectedRunId: createId("run"),
      idempotencyKey: "steer-refuse",
      messageId: accepted.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    };
    await expect(store.steerThreadInput(request)).rejects.toMatchObject({
      code: "conflict",
    });
    // A Runner whose engine cannot steer, and that cannot restart an attempt.
    await database
      .updateTable("runners")
      .set({
        moduleDescriptors: sql`jsonb_set(module_descriptors, '{agents,harnessDrivers,0,steering}', 'false')`,
      })
      .where("id", "=", f.runnerId)
      .execute();
    await expect(
      store.steerThreadInput({
        ...request,
        expectedRunId: f.initial.run!.id,
        idempotencyKey: "steer-unsupported",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await database
      .updateTable("threads")
      .set({
        inputQueuePaused: true,
        inputQueuePausedBy: f.userId,
      })
      .where("id", "=", f.thread.id)
      .execute();
    await expect(
      store.steerThreadInput({
        ...request,
        expectedRunId: f.initial.run!.id,
        idempotencyKey: "steer-paused",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["state", "steerCommandId"])
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      state: "pending",
      steerCommandId: null,
    });
  });
  it("restores a definitively refused steer but never redelivers an unknown steer", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("settle");
    const refusedInput = await queued(f, "refused");
    const refused = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-refused",
      messageId: refusedInput.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    if (!refused.command) throw new Error("Expected steer command");
    await store.refuseSteer(refused.command.id, "Driver refused");
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", refusedInput.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      runId: null,
      state: "pending",
      steerCommandId: null,
    });
    const direct = await store.enqueueThreadInput({
      threadId: f.thread.id,
      requestedBy: f.userId,
      source: { kind: "human" },
      policy: "steer",
      idempotencyKey: "direct-steer-refused",
      content: [{ type: "text", text: "Direct steer" }],
    });
    if (!direct.command) throw new Error("Expected direct steer command");
    await store.refuseSteer(direct.command.id, "Driver refused");
    await expect(
      readTranscriptItem(database, {
        viewerId: f.userId,
        scope: { kind: "thread", threadId: f.thread.id },
        itemId: direct.message.id,
      }),
    ).resolves.toMatchObject({
      kind: "item",
      item: {
        kind: "message",
        messageId: direct.message.id,
        delivery: { status: "failed", reason: "Steer was not delivered: steer refused." },
      },
      body: { kind: "message", message: { content: [{ type: "text", text: "Direct steer" }] } },
    });
    const unknownInput = await queued(f, "unknown");
    const unknown = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-unknown",
      messageId: unknownInput.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    if (!unknown.command) throw new Error("Expected steer command");
    await store.markSteerUnknown(unknown.command.id, "Lost acknowledgement");
    const scope = { kind: "thread", threadId: f.thread.id } as const;
    const read = { viewerId: f.userId, scope };
    await expect(
      readTranscriptItem(database, { ...read, itemId: unknownInput.message.id }),
    ).resolves.toMatchObject({
      kind: "item",
      item: {
        kind: "message",
        messageId: unknownInput.message.id,
        delivery: { status: "unconfirmed", reason: "Message delivery could not be confirmed." },
      },
    });
    await expect(
      readTranscriptItem(database, { ...read, itemId: refusedInput.message.id }),
    ).resolves.toEqual({ kind: "unavailable" });

    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: {
          status: "completed",
        },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "run.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", unknownInput.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      runId: f.initial.run!.id,
      state: "unknown",
      steerCommandId: unknown.command.id,
    });
    // The Run may already have heard it, so it is no longer the queue's to offer.
    const queue = await store.getThreadInputQueue({
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(queue.items.map(({ message }) => message.id)).not.toContain(unknownInput.message.id);
  });
  it("revalidates the personal owner when claiming a promoted steer without ending its active Run", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("claim-revoked");
    const accepted = await queued(f, "claim-revoked");
    const promoted = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-claim-revoked",
      messageId: accepted.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    if (!promoted.command) throw new Error("Expected steer command");
    await database
      .updateTable("users")
      .set({ disabledAt: new Date() })
      .where("id", "=", f.userId)
      .execute();
    const claim = await store.claimCommand(promoted.command.id, "revoked-steer-dispatcher");
    expect(claim?.terminalFailure).toBe(
      "The Run can no longer accept this message under its original execution authority.",
    );
    await expect(
      database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", f.initial.run!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: "running",
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      state: "claimed",
    });
  });
  it("serializes promotion against completion without duplicating or losing the queued message", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("completion-race");
    const accepted = await queued(f, "completion-race");
    const [promotion, completion] = await Promise.allSettled([
      store.steerThreadInput({
        expectedRunId: f.initial.run!.id,
        idempotencyKey: "steer-completion-race",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data: {
            status: "completed",
          },
          environmentId: f.environmentId,
          ordinal: 1,
          runId: f.initial.run!.id,
          threadId: f.thread.id,
          type: "run.completed",
        }),
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
      }),
    ]);
    expect(completion.status).toBe("fulfilled");
    if (promotion.status === "rejected")
      expect(promotion.reason).toMatchObject({
        code: "conflict",
      });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["state", "runId", "steerCommandId"])
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      state: "pending",
      runId: null,
      steerCommandId: null,
    });
    await expect(
      database
        .selectFrom("runs")
        .select(["seedInputId", "status"])
        .where("threadId", "=", f.thread.id)
        .where("status", "=", "queued")
        .execute(),
    ).resolves.toEqual([
      {
        seedInputId: accepted.message.id,
        status: "queued",
      },
    ]);
    await expect(queued(f, "completion-race")).resolves.toMatchObject({
      message: {
        id: accepted.message.id,
      },
      wasDuplicate: true,
    });
  });
  it("withdraws one's own queued message behind an active Run and keeps the Message", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("withdraw");
    const accepted = await queued(f, "withdraw");
    const request = {
      idempotencyKey: "cancel-withdraw",
      messageId: accepted.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    };
    const cancelled = await store.cancelThreadInput(request);
    expect(cancelled).toMatchObject({
      input: {
        cancelReason: "withdrawn",
        messageId: accepted.message.id,
        state: "cancelled",
      },
      wasDuplicate: false,
    });
    await expect(
      database
        .selectFrom("messages")
        .select("id")
        .where("id", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      id: accepted.message.id,
    });
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [],
    });
    await expect(store.cancelThreadInput(request)).resolves.toMatchObject({
      input: {
        cancelReason: "withdrawn",
        state: "cancelled",
      },
      wasDuplicate: true,
    });
    await expect(
      store.cancelThreadInput({
        ...request,
        idempotencyKey: "cancel-withdraw-again",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      database
        .selectFrom("runs")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .where("threadId", "=", f.thread.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      count: "1",
    });
  });
  it("neither lists nor withdraws a message once a queued Run seeds it", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("seeded");
    const accepted = await queued(f, "seeded");
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: {
          status: "completed",
        },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "run.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const queuedRuns = await database
      .selectFrom("runs")
      .select(["id", "seedInputId", "status"])
      .where("threadId", "=", f.thread.id)
      .where("status", "=", "queued")
      .execute();
    expect(queuedRuns).toEqual([
      {
        id: expect.any(String),
        seedInputId: accepted.message.id,
        status: "queued",
      },
    ]);
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [],
      steerRunId: queuedRuns[0]!.id,
    });
    await expect(
      store.steerThreadInput({
        expectedRunId: queuedRuns[0]!.id,
        idempotencyKey: "steer-own-seed",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      store.cancelThreadInput({
        idempotencyKey: "cancel-seeded",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["cancelReason", "state"])
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      cancelReason: null,
      state: "pending",
    });
  });
  it("withdraws a queued message left waiting on a paused, idle Thread", async ({
    storeFixture,
  }) => {
    const { fixture, queued, database, store } = storeFixture;
    const f = await fixture("paused");
    const accepted = await queued(f, "paused");
    await database
      .updateTable("threads")
      .set({
        inputQueuePaused: true,
        inputQueuePausedBy: f.userId,
      })
      .where("id", "=", f.thread.id)
      .execute();
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: {
          status: "completed",
        },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "run.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await expect(
      database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", f.thread.id)
        .where("status", "in", ["queued", "running"])
        .execute(),
    ).resolves.toEqual([]);
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [
        {
          canCancel: true,
          canSteer: false,
          message: {
            id: accepted.message.id,
          },
        },
      ],
      paused: true,
      steerRunId: null,
    });
    await expect(
      store.cancelThreadInput({
        idempotencyKey: "cancel-paused",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      input: {
        cancelReason: "withdrawn",
        state: "cancelled",
      },
      wasDuplicate: false,
    });
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [],
    });
  });
  it("refuses a nonowner's withdrawal of a personal queued message", async ({ storeFixture }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("withdraw-other");
    const sent = await queued(f, "withdraw-other");
    await expect(
      store.cancelThreadInput({
        idempotencyKey: "unauthorized-withdrawal",
        messageId: sent.message.id,
        requestedBy: await store.createUser("Outsider"),
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(
      await database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", sent.message.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "pending" });
  });

  it("refuses to withdraw a message a promotion has already claimed", async ({ storeFixture }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("withdraw-claimed");
    const accepted = await queued(f, "withdraw-claimed");
    const promoted = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-withdraw-claimed",
      messageId: accepted.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    if (!promoted.command) throw new Error("Expected steer command");
    await expect(
      store.cancelThreadInput({
        idempotencyKey: "cancel-withdraw-claimed",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "This message is no longer waiting in the queue",
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["cancelReason", "runId", "state", "steerCommandId"])
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      cancelReason: null,
      runId: f.initial.run!.id,
      state: "claimed",
      steerCommandId: promoted.command.id,
    });
  });
  it("refuses to withdraw from an archived Thread", async ({ storeFixture }) => {
    const { fixture, queued, database, store } = storeFixture;
    const f = await fixture("withdraw-archived");
    const accepted = await queued(f, "withdraw-archived");
    await database
      .updateTable("threads")
      .set({
        status: "archived",
        updatedAt: new Date(),
      })
      .where("id", "=", f.thread.id)
      .execute();
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [
        {
          canCancel: false,
          canSteer: false,
          message: {
            id: accepted.message.id,
          },
        },
      ],
      steerRunId: null,
    });
    await expect(
      store.cancelThreadInput({
        idempotencyKey: "cancel-withdraw-archived",
        messageId: accepted.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Archived tasks cannot run",
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["cancelReason", "state", "steerCommandId"])
        .where("messageId", "=", accepted.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      cancelReason: null,
      state: "pending",
      steerCommandId: null,
    });
  });
  it("hides withdrawn and unassigned inputs while retaining their canonical messages", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("snapshot");
    const withdrawn = await queued(f, "snapshot-withdrawn");
    const kept = await queued(f, "snapshot-kept");
    await store.cancelThreadInput({
      idempotencyKey: "cancel-snapshot",
      messageId: withdrawn.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    const page = await readTranscriptPage(database, {
      viewerId: f.userId,
      scope: { kind: "thread", threadId: f.thread.id },
    });
    if (page.kind !== "page") throw new Error("Expected thread page");
    expect(page.items.filter(({ kind }) => kind === "message").map(({ id }) => id)).toEqual([
      f.initial.message.id,
    ]);
    expect(page.hasMore).toBe(false);
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["state", "cancelReason"])
        .where("messageId", "=", withdrawn.message.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "cancelled", cancelReason: "withdrawn" });
    expect(
      await database
        .selectFrom("messages")
        .select(["id", "published"])
        .where("id", "in", [withdrawn.message.id, kept.message.id])
        .orderBy("id")
        .execute(),
    ).toEqual(
      [withdrawn.message.id, kept.message.id].sort().map((id) => ({ id, published: false })),
    );
  });

  /*
   * Queue order and conversation placement. What can go wrong:
   * - a person rearranges the queue but the Host still admits the old order;
   * - a message sent after a move jumps ahead of the rearranged ones;
   * - a move reaches a message a Run already owns (seeded or steered), or is
   *   placed before a neighbour that has left the queue, and silently
   *   reorders around something that is no longer waiting;
   * - someone moves another member's message or an Opensteer follow-up;
   * - a retried move replays over a newer arrangement;
   * - a paused queue forgets the order it was given before Resume;
   * - an archived Thread is still rearranged;
   * - a queued message joins the conversation where it was sent, inside the
   *   turn that was running, instead of where a Run takes it, so the next
   *   turn's history misses what came before it.
   */

  it("admits queued messages in the order the person arranges them", async ({ storeFixture }) => {
    const { fixture, queued, order, move, complete, queuedRunSeed } = storeFixture;
    const f = await fixture("arrange");
    const a = await queued(f, "arrange-a");
    const b = await queued(f, "arrange-b");
    const c = await queued(f, "arrange-c");
    await expect(order(f)).resolves.toEqual([a.message.id, b.message.id, c.message.id]);
    const moved = await move(f, c.message.id, a.message.id, "move-arrange-1");
    expect(moved).toMatchObject({
      wasDuplicate: false,
    });
    await expect(order(f)).resolves.toEqual([c.message.id, a.message.id, b.message.id]);
    await move(f, a.message.id, null, "move-arrange-2");
    await expect(order(f)).resolves.toEqual([c.message.id, b.message.id, a.message.id]);
    // Moving a message before itself, or to where it already is, changes nothing.
    await move(f, b.message.id, a.message.id, "move-arrange-3");
    await move(f, b.message.id, b.message.id, "move-arrange-4");
    await expect(order(f)).resolves.toEqual([c.message.id, b.message.id, a.message.id]);
    const d = await queued(f, "arrange-d");
    await expect(order(f)).resolves.toEqual([
      c.message.id,
      b.message.id,
      a.message.id,
      d.message.id,
    ]);
    await complete(f, 1);
    await expect(queuedRunSeed(f)).resolves.toBe(c.message.id);
    await expect(order(f)).resolves.toEqual([b.message.id, a.message.id, d.message.id]);
  });
  it("reserves continuation budgets before settling returned steer messages", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database, complete, queuedRunSeed } = storeFixture;
    const f = await fixture("budget-message-order");
    const a = await queued(f, "budget-a");
    const b = await queued(f, "budget-b");
    await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "budget-steer",
      messageId: b.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    const pending = await database
      .selectFrom("threadInputs")
      .select("causalChainId")
      .where("messageId", "=", a.message.id)
      .executeTakeFirstOrThrow();
    const barrier = pauseAfterLock(database, (node) => /"name":"causal_?chains"/iu.test(node));
    const peer = barrier.database.transaction().execute(async (transaction) => {
      await transaction
        .selectFrom("causalChains")
        .select("id")
        .where("id", "=", pending.causalChainId!)
        .forNoKeyUpdate()
        .execute();
      await transaction
        .selectFrom("messages")
        .select("id")
        .where("id", "=", b.message.id)
        .forNoKeyUpdate()
        .execute();
    });
    void peer.catch(() => undefined);
    let completion: Promise<void> | undefined;
    try {
      await barrier.reached;
      completion = complete(f, 1);
      void completion.catch(() => undefined);
      await expect
        .poll(async () =>
          (
            await sql<{
              query: string;
            }>`select query from pg_stat_activity
        where datname=current_database() and application_name='opensteer-thread-input-queue-test' and wait_event_type='Lock'
      `.execute(database)
          ).rows.some(({ query }) => query.includes('"causal_chains"')),
        )
        .toBe(true);
      barrier.release();
      const results = await Promise.allSettled([peer, completion]);
      expect(barrier.conflicts).toEqual([]);
      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
      await expect(queuedRunSeed(f)).resolves.toBe(a.message.id);
    } finally {
      barrier.release();
      await Promise.allSettled([peer, completion]);
    }
  });
  it("refuses to move a message a Run already owns or to place one beside it", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, move, complete, queuedRunSeed, order } = storeFixture;
    const f = await fixture("owned");
    const a = await queued(f, "owned-a");
    const b = await queued(f, "owned-b");
    const c = await queued(f, "owned-c");
    await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-owned",
      messageId: b.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    const gone = {
      code: "conflict",
      message: "This message is no longer waiting in the queue",
    };
    await expect(move(f, b.message.id, a.message.id, "move-steered")).rejects.toMatchObject(gone);
    await expect(move(f, a.message.id, b.message.id, "move-before-steered")).rejects.toMatchObject(
      gone,
    );
    await store.cancelThreadInput({
      idempotencyKey: "cancel-owned",
      messageId: c.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await expect(
      move(f, a.message.id, c.message.id, "move-before-withdrawn"),
    ).rejects.toMatchObject(gone);
    const d = await queued(f, "owned-d");
    await complete(f, 1);
    await expect(queuedRunSeed(f)).resolves.toBe(a.message.id);
    await expect(move(f, a.message.id, null, "move-seeded")).rejects.toMatchObject(gone);
    await expect(move(f, d.message.id, a.message.id, "move-before-seeded")).rejects.toMatchObject(
      gone,
    );
    await expect(
      move(f, d.message.id, createId("message"), "move-before-unknown"),
    ).rejects.toMatchObject(gone);
    // The steer was never dispatched, so the ended Run handed it back to the queue.
    await expect(order(f)).resolves.toEqual([b.message.id, d.message.id]);
  });
  for (const revoked of [false, true]) {
    it(`lets the person manage their connection's queue, revoked=${revoked}`, async ({
      storeFixture,
    }) => {
      const { fixture, queued, database, store } = storeFixture;
      const f = await fixture(`connection-person-${revoked}`);
      const connections = new AgentConnectionStore(database);
      const createConnection = async () => {
        const connection = await connections.create({
          userId: f.userId,
          label: "Agent",
          clientName: "Agent",
          accessMode: "full-access",

          resource: "https://test-host.invalid/internal/v1/mcp",
          expiresAt: new Date(Date.now() + 60_000),
        });
        await connections.connect(connection.id, {
          accessHash: createHash("sha256").update(connection.id).digest("hex"),
        });
        return {
          kind: "connection",
          connectionId: connection.id,
          userId: f.userId,
          accessMode: "full-access",
        } as const;
      };
      const author = await createConnection();
      const other = await createConnection();
      const anchor = await queued(f, "connection-anchor");
      const send = (key: string) =>
        store.enqueueThreadInput({
          authority: author,
          content: [
            {
              type: "text",
              text: key,
            },
          ],
          idempotencyKey: key,
          policy: "queue",
          requestedBy: f.userId,
          source: {
            kind: "connection",
            connectionId: author.connectionId,
          },
          threadId: f.thread.id,
        });
      const cancel = await send("connection-cancel");
      const move = await send("connection-move");
      const steer = await send("connection-steer");
      if (revoked) {
        await connections.revoke(f.userId, author.connectionId);
        await expect(
          store.enqueueThreadInput({
            authority: author,
            content: [{ type: "text", text: "Try a new pick" }],
            execution: { harnessInstanceId: f.harness.id, modelSelection },
            idempotencyKey: "after-revocation",
            policy: "auto",
            requestedBy: f.userId,
            source: { kind: "connection", connectionId: author.connectionId },
            threadId: f.thread.id,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }
      const person = {
        requestedBy: f.userId,
        threadId: f.thread.id,
      };
      const view = await store.getThreadInputQueue(person);
      expect(view.items.filter(({ message }) => message.id !== anchor.message.id)).toEqual(
        expect.arrayContaining(
          [cancel, move, steer].map(({ message }) =>
            expect.objectContaining({
              message: expect.objectContaining({
                id: message.id,
              }),
              canCancel: true,
              canMove: true,
              canSteer: true,
            }),
          ),
        ),
      );
      for (const caller of [
        {
          ...person,
          authority: other,
        },
      ]) {
        const restricted = await store.getThreadInputQueue(caller);
        expect(
          restricted.items.find(({ message }) => message.id === cancel.message.id),
        ).toMatchObject({
          canCancel: false,
          canMove: false,
          canSteer: false,
        });
        await expect(
          store.cancelThreadInput({
            ...caller,
            messageId: cancel.message.id,
            idempotencyKey: `cancel-denied-${caller.requestedBy}-${"authority" in caller}`,
          }),
        ).rejects.toMatchObject({
          code: "forbidden",
        });
        await expect(
          store.moveThreadInput({
            ...caller,
            messageId: move.message.id,
            beforeMessageId: anchor.message.id,
            idempotencyKey: `move-denied-${caller.requestedBy}-${"authority" in caller}`,
          }),
        ).rejects.toMatchObject({
          code: "forbidden",
        });
        await expect(
          store.steerThreadInput({
            ...caller,
            messageId: steer.message.id,
            expectedRunId: f.initial.run!.id,
            idempotencyKey: `steer-denied-${caller.requestedBy}-${"authority" in caller}`,
          }),
        ).rejects.toMatchObject({
          code: "forbidden",
        });
      }
      await store.moveThreadInput({
        ...person,
        messageId: move.message.id,
        beforeMessageId: anchor.message.id,
        idempotencyKey: "person-move",
      });
      expect((await store.getThreadInputQueue(person)).items[0]?.message.id).toBe(move.message.id);
      await store.cancelThreadInput({
        ...person,
        messageId: cancel.message.id,
        idempotencyKey: "person-cancel",
      });
      await store.steerThreadInput({
        ...person,
        messageId: steer.message.id,
        expectedRunId: f.initial.run!.id,
        idempotencyKey: "person-steer",
      });
      const remaining = (await store.getThreadInputQueue(person)).items.map(
        ({ message }) => message.id,
      );
      expect(remaining).toEqual([move.message.id, anchor.message.id]);
    });
  }
  it("moves the person's queued messages around a platform continuation without moving it", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, move, order } = storeFixture;
    const f = await fixture("own-move");
    const mine = await queued(f, "own-move");
    const followUp = await store.enqueueThreadInput({
      content: [{ text: "Request fulfilled. Continue.", type: "text" }],
      idempotencyKey: "platform-own-move",
      policy: "queue",
      requestedBy: f.userId,
      source: {
        cause: "request-resolved",
        kind: "platform",
        referenceId: "req_own_move",
        sourceRunId: f.initial.run!.id,
      },
      threadId: f.thread.id,
    });
    const view = await store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id });
    expect(
      view.items.map(({ canMove, canCancel, message }) => ({ canMove, canCancel, id: message.id })),
    ).toEqual([
      { canMove: true, canCancel: true, id: mine.message.id },
      { canMove: false, canCancel: false, id: followUp.message.id },
    ]);
    await expect(
      move(f, followUp.message.id, mine.message.id, "move-follow-up"),
    ).rejects.toMatchObject({ code: "forbidden" });
    await move(f, mine.message.id, null, "move-mine-last");
    await expect(order(f)).resolves.toEqual([followUp.message.id, mine.message.id]);
  });
  it("replays a retried move instead of applying it over a newer arrangement", async ({
    storeFixture,
  }) => {
    const { fixture, queued, move, order } = storeFixture;
    const f = await fixture("move-replay");
    const a = await queued(f, "move-replay-a");
    const b = await queued(f, "move-replay-b");
    await move(f, b.message.id, a.message.id, "move-replay-1");
    await move(f, b.message.id, null, "move-replay-2");
    await expect(order(f)).resolves.toEqual([a.message.id, b.message.id]);
    await expect(move(f, b.message.id, a.message.id, "move-replay-1")).resolves.toMatchObject({
      wasDuplicate: true,
    });
    await expect(order(f)).resolves.toEqual([a.message.id, b.message.id]);
    await expect(move(f, a.message.id, null, "move-replay-1")).rejects.toMatchObject({
      code: "conflict",
      message: "The idempotency key was already used for a different command",
    });
  });
  it("keeps the arranged order through a pause and admits it on Resume", async ({
    storeFixture,
  }) => {
    const { fixture, queued, database, complete, move, queuedRunSeed, store } = storeFixture;
    const f = await fixture("move-paused");
    const a = await queued(f, "move-paused-a");
    const b = await queued(f, "move-paused-b");
    await database
      .updateTable("threads")
      .set({
        inputQueuePaused: true,
        inputQueuePausedBy: f.userId,
      })
      .where("id", "=", f.thread.id)
      .execute();
    await complete(f, 1);
    await move(f, b.message.id, a.message.id, "move-paused");
    await expect(queuedRunSeed(f)).resolves.toBeNull();
    await store.resumeThreadInputQueue({
      idempotencyKey: "resume-move-paused",
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await expect(queuedRunSeed(f)).resolves.toBe(b.message.id);
  });
  it("refuses to rearrange an archived Thread", async ({ storeFixture }) => {
    const { fixture, queued, database, store, move } = storeFixture;
    const f = await fixture("move-archived");
    const a = await queued(f, "move-archived-a");
    const b = await queued(f, "move-archived-b");
    await database
      .updateTable("threads")
      .set({
        status: "archived",
        updatedAt: new Date(),
      })
      .where("id", "=", f.thread.id)
      .execute();
    await expect(
      store.getThreadInputQueue({
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({
      items: [
        {
          canMove: false,
        },
        {
          canMove: false,
        },
      ],
    });
    await expect(move(f, b.message.id, a.message.id, "move-archived")).rejects.toMatchObject({
      code: "conflict",
      message: "Archived tasks cannot run",
    });
  });
  it("places a queued message after everything the Thread said while it waited", async ({
    storeFixture,
  }) => {
    const {
      fixture,
      queued,
      move,
      assistantReply,
      complete,
      queuedRunSeed,
      messageSequences,
      threadItems,
      database,
      store,
    } = storeFixture;
    const f = await fixture("placed");
    const a = await queued(f, "placed-a");
    const b = await queued(f, "placed-b");
    await move(f, b.message.id, a.message.id, "move-placed");
    const reply = await assistantReply(f, 1);
    await complete(f, 2);
    await expect(queuedRunSeed(f)).resolves.toBe(b.message.id);
    const sequences = await messageSequences(f);
    expect(sequences.map(({ id }) => id)).toEqual([
      f.initial.message.id,
      a.message.id,
      reply,
      b.message.id,
    ]);
    const items = await threadItems(f);
    expect(items.filter(({ kind }) => kind === "message").map(({ id }) => id)).toEqual([
      f.initial.message.id,
      reply,
      b.message.id,
    ]);
    const placedAt = items.findIndex(({ id }) => id === b.message.id);
    expect(items[placedAt]).toMatchObject({ kind: "message", isTurnStart: true });
    const seededRun = await database
      .selectFrom("runs")
      .select("id")
      .where("seedInputId", "=", b.message.id)
      .executeTakeFirstOrThrow();
    expect(items[placedAt + 1]).toMatchObject({ kind: "run", runId: seededRun.id });
    const command = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", seededRun.id)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow();
    await store.claimCommand(command.id, "placed-dispatcher");
    const context = await store.loadRunDispatchContext(command.id);
    expect(context.inputs.map(({ id }) => id)).toEqual([b.message.id]);
    expect(context.history.map(({ id }) => id)).toContain(reply);
    expect(context.history.map(({ id }) => id)).not.toContain(a.message.id);
  });
  it("leaves a message sent to an idle Thread where it was sent", async ({ storeFixture }) => {
    const { fixture, complete, messageSequences, queued } = storeFixture;
    const f = await fixture("placed-idle");
    await complete(f, 1);
    const before = await messageSequences(f);
    const next = await queued(f, "placed-idle");
    expect(next.disposition).toBe("run-queued");
    const after = await messageSequences(f);
    expect(after.at(-1)).toEqual({
      id: next.message.id,
      sequence: String(before.length),
    });
  });
  it("places a steered message where the running turn takes it", async ({ storeFixture }) => {
    const { fixture, queued, assistantReply, store, messageSequences, threadItems } = storeFixture;
    const f = await fixture("placed-steer");
    const a = await queued(f, "placed-steer");
    const reply = await assistantReply(f, 1);
    const steer = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-placed",
      messageId: a.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    const sequences = await messageSequences(f);
    expect(sequences.map(({ id }) => id)).toEqual([f.initial.message.id, reply, a.message.id]);
    const claimedItems = await threadItems(f);
    expect(claimedItems).toContainEqual(
      expect.objectContaining({
        kind: "message",
        messageId: a.message.id,
        runId: f.initial.run!.id,
        view: expect.objectContaining({ published: false }),
      }),
    );
    expect(claimedItems.findIndex(({ id }) => id === a.message.id)).toBeGreaterThan(
      claimedItems.findIndex(({ id }) => id === reply),
    );
    expect(steer.command).not.toBeNull();
    await store.claimCommand(steer.command!.id, "placed-steer-dispatcher");
    await store.succeedCommand(steer.command!.id);
    await expect(threadItems(f)).resolves.toContainEqual(
      expect.objectContaining({
        kind: "message",
        messageId: a.message.id,
        runId: f.initial.run!.id,
        view: expect.objectContaining({ published: true }),
      }),
    );
  });
  it("moves a steered message behind pre-steer trace flushed between claim and message.injected", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, messageSequences, threadItems } = storeFixture;
    const f = await fixture("placed-steer-race");
    const a = await queued(f, "placed-steer-race");
    const steer = await store.steerThreadInput({
      expectedRunId: f.initial.run!.id,
      idempotencyKey: "steer-placed-race",
      messageId: a.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(steer.command).not.toBeNull();
    // Before `message.injected` arrives, the running turn flushes pre-steer reasoning and prose.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { blockId: "reasoning", text: "Pre-steer thinking" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "reasoning.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const preSteerProseId = createId("message");
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { content: [{ type: "text", text: "Pre-steer note" }], messageId: preSteerProseId },
        environmentId: f.environmentId,
        ordinal: 2,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "assistant.message",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { messageId: a.message.id },
        environmentId: f.environmentId,
        ordinal: 3,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "message.injected",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    const sequences = await messageSequences(f);
    expect(sequences.map(({ id }) => id)).toEqual([
      f.initial.message.id,
      preSteerProseId,
      a.message.id,
    ]);
    const items = await threadItems(f);
    const reasoningIdx = items.findIndex((item) => item.kind === "reasoning");
    const proseIdx = items.findIndex((item) => item.id === preSteerProseId);
    const steerIdx = items.findIndex((item) => item.id === a.message.id);
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(proseIdx).toBeGreaterThan(reasoningIdx);
    expect(steerIdx).toBeGreaterThan(proseIdx);
    expect(items[steerIdx]?.view).toMatchObject({ published: true });
  });

  it("offers immediate steering across queued, starting, and working phases while excluding waiting and unsupported drivers", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    for (const mode of [
      { name: "native", steering: true, capabilities: ["filesystem"] as const },
      { name: "restart", steering: false, capabilities: ["filesystem", "attempts-v1"] as const },
    ]) {
      const f = await fixture(`immediate-${mode.name}`, {
        phase: "queued",
        steering: mode.steering,
        capabilities: [...mode.capabilities],
      });
      const follow = await queued(f, `immediate-${mode.name}-m2`);
      const runId = f.initial.run!.id;

      // 1. Immediately while Run 1 is still `queued` (before claim or engine spawn).
      await expect(
        store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }),
      ).resolves.toMatchObject({
        steerRunId: runId,
        items: [{ message: { id: follow.message.id }, canSteer: true }],
      });

      // 2. While Run 1 is `starting` (unbound, right after `run.execute` claim).
      await store.claimCommand(f.initial.command!.id, `imm-disp-${mode.name}`);
      await expect(
        store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }),
      ).resolves.toMatchObject({
        steerRunId: runId,
        items: [{ message: { id: follow.message.id }, canSteer: true }],
      });

      // 3. While Run 1 is `starting` (bound, spawning / waiting on TTFT with `working_at` set).
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity,
        harnessInstanceId: f.harness.id,
        leaseTokenHash: `imm-lease-${mode.name}`,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        runId,
        threadId: f.thread.id,
      });
      await database
        .updateTable("runAttempts")
        .set({ workingAt: new Date() })
        .where("runId", "=", runId)
        .where("status", "=", "current")
        .execute();
      await expect(
        store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }),
      ).resolves.toMatchObject({
        steerRunId: runId,
        items: [{ message: { id: follow.message.id }, canSteer: true }],
      });

      // 4. `waiting` (open live Request) must still disable steering.
      await database
        .updateTable("runs")
        .set({ status: "waiting" })
        .where("id", "=", runId)
        .execute();
      await expect(
        store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }),
      ).resolves.toMatchObject({
        steerRunId: null,
        items: [{ message: { id: follow.message.id }, canSteer: false }],
      });
      await database
        .updateTable("runs")
        .set({ status: "starting" })
        .where("id", "=", runId)
        .execute();

      // 5. `run.started` transitions to `running` seamlessly with steering still available.
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          data: { status: "running" },
          environmentId: f.environmentId,
          ordinal: 0,
          runId,
          threadId: f.thread.id,
          type: "run.started",
        }),
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
      });
      await expect(
        store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }),
      ).resolves.toMatchObject({
        steerRunId: runId,
        items: [{ message: { id: follow.message.id }, canSteer: true }],
      });
    }

    // A driver without native steering AND without `attempts-v1` stays non-steerable.
    const unsupported = await fixture("immediate-unsupported", {
      phase: "queued",
      steering: false,
      capabilities: ["filesystem"],
    });
    const unsupportedMsg = await queued(unsupported, "immediate-unsupported-m2");
    await expect(
      store.getThreadInputQueue({
        requestedBy: unsupported.userId,
        threadId: unsupported.thread.id,
      }),
    ).resolves.toMatchObject({
      steerRunId: null,
      items: [{ message: { id: unsupportedMsg.message.id }, canSteer: false }],
    });
  });

  it("coalesces a message steered while queued into the initial run.execute batch and delivers both on run.started", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database, threadItems } = storeFixture;
    // Works identically on restart-only drivers too (zero wasted restarts!).
    const f = await fixture("steer-queued", {
      phase: "queued",
      steering: false,
      capabilities: ["filesystem", "attempts-v1"],
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-queued-m2");
    const steered = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-queued-key",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(steered.disposition).toBe("steering");
    expect(steered.command?.type).toBe("run.steer");
    expect(steered.command?.payload).toMatchObject({
      batchedInExecute: true,
      messageId: m2.message.id,
    });
    // Idempotent replay succeeds.
    await expect(
      store.steerThreadInput({
        expectedRunId: runId,
        idempotencyKey: "steer-queued-key",
        messageId: m2.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).resolves.toMatchObject({ wasDuplicate: true });

    // Removed from queue and immediately placed in the transcript.
    await expect(
      store.getThreadInputQueue({ requestedBy: f.userId, threadId: f.thread.id }),
    ).resolves.toMatchObject({ items: [], steerRunId: runId });
    await expect(threadItems(f)).resolves.toContainEqual(
      expect.objectContaining({ kind: "message", messageId: m2.message.id, runId }),
    );

    // The batched steer command is never listed or claimed separately.
    const listed = await store.listPendingCommands();
    expect(listed.map(({ id }) => id)).not.toContain(steered.command!.id);
    expect(await store.claimCommand(steered.command!.id, "batched-disp")).toBeNull();

    // Claiming `run.execute` loads both M1 and M2 in sequence order.
    const claimedExecute = await store.claimCommand(f.initial.command!.id, "batched-disp");
    expect(claimedExecute).not.toBeNull();
    const dispatchContext = await store.loadRunDispatchContext(f.initial.command!.id);
    expect(dispatchContext.inputs.map(({ id }) => id)).toEqual([
      f.initial.message.id,
      m2.message.id,
    ]);

    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "steer-queued-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    // Both M1 and M2 are marked delivered and the batched steer command succeeds.
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "state"])
        .where("messageId", "in", [f.initial.message.id, m2.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: f.initial.message.id, state: "delivered" },
      { messageId: m2.message.id, state: "delivered" },
    ]);
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", steered.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "succeeded" });
  });

  it("settles batched queued steers safely: requeues before dispatch, marks unknown after unproven dispatch", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;

    // (a) Run fails BEFORE dispatch (`dispatchedAt == null`) -> M2 cleanly requeues to `pending`.
    const before = await fixture("batched-fail-before", { phase: "queued" });
    const m2Before = await queued(before, "batched-fail-before-m2");
    const steerBefore = await store.steerThreadInput({
      expectedRunId: before.initial.run!.id,
      idempotencyKey: "steer-batched-before",
      messageId: m2Before.message.id,
      requestedBy: before.userId,
      threadId: before.thread.id,
    });
    await store.claimCommand(before.initial.command!.id, "fail-before-disp");
    await store.failCommand(before.initial.command!.id, "Failed before Runner binding");
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2Before.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", steerBefore.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "failed" });

    // (b) Run fails AFTER binding/dispatch without `run.started` -> M2 is marked `unknown` (never duplicated).
    const after = await fixture("batched-fail-after", { phase: "queued" });
    const m2After = await queued(after, "batched-fail-after-m2");
    const steerAfter = await store.steerThreadInput({
      expectedRunId: after.initial.run!.id,
      idempotencyKey: "steer-batched-after",
      messageId: m2After.message.id,
      requestedBy: after.userId,
      threadId: after.thread.id,
    });
    await store.claimCommand(after.initial.command!.id, "fail-after-disp");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: after.harness.id,
      leaseTokenHash: "fail-after-lease",
      runnerBootId: after.runnerBootId,
      runnerId: after.runnerId,
      runId: after.initial.run!.id,
      threadId: after.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: after.environmentId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: {
          code: "harness_error",
          message: "Crashed before run.started",
          retryable: false,
          status: "failed",
        },
        environmentId: after.environmentId,
        ordinal: 0,
        runId: after.initial.run!.id,
        threadId: after.thread.id,
        type: "run.failed",
      }),
      runnerBootId: after.runnerBootId,
      runnerId: after.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["state", "cancelReason"])
        .where("messageId", "=", m2After.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "unknown", cancelReason: null });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", steerAfter.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "unknown" });
  });

  it("parks a native steer during starting, excludes it from run.execute, and dispatches it immediately on run.started", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-starting-native", {
      phase: "starting-unbound",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-starting-native-m2");
    const steered = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-starting-native-key",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(steered.disposition).toBe("steering");
    expect(steered.command?.type).toBe("run.steer");
    expect(steered.command?.status).toBe("pending");

    // Excluded from `run.execute.inputs` (no double delivery even if committed before loadRunDispatchContext).
    const dispatchContext = await store.loadRunDispatchContext(f.initial.command!.id);
    expect(dispatchContext.inputs.map(({ id }) => id)).toEqual([f.initial.message.id]);

    // Held while `starting` (not listed, and direct claim returns null without failing it).
    expect((await store.listPendingCommands()).map(({ id }) => id)).not.toContain(
      steered.command!.id,
    );
    expect(await store.claimCommand(steered.command!.id, "starting-disp")).toBeNull();
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", steered.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "pending" });

    // Bind and emit `run.started`: M1 is delivered, M2 stays `claimed` and immediately becomes dispatchable.
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "steer-starting-native-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "state"])
        .where("messageId", "in", [f.initial.message.id, m2.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: f.initial.message.id, state: "delivered" },
      { messageId: m2.message.id, state: "claimed" },
    ]);
    expect((await store.listPendingCommands()).map(({ id }) => id)).toContain(steered.command!.id);
    const claimedSteer = await store.claimCommand(steered.command!.id, "starting-disp");
    expect(claimedSteer?.command.id).toBe(steered.command!.id);
    const steerInput = await store.loadSteerDispatchInput(steered.command!.id);
    expect(steerInput.message.id).toBe(m2.message.id);
    await store.succeedCommand(steered.command!.id);
    await expect(
      database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "delivered" });

    // If a `starting` Run fails before `run.started`, a parked native steer cleanly requeues to `pending`.
    const failed = await fixture("steer-starting-native-fail", {
      phase: "starting-bound",
      steering: true,
    });
    const m2Fail = await queued(failed, "steer-starting-native-fail-m2");
    await store.steerThreadInput({
      expectedRunId: failed.initial.run!.id,
      idempotencyKey: "steer-starting-native-fail-key",
      messageId: m2Fail.message.id,
      requestedBy: failed.userId,
      threadId: failed.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: failed.environmentId,
      event: pendingEvent({
        bindingGeneration: failed.bindingGeneration,
        data: {
          code: "harness_error",
          message: "Failed before start",
          retryable: false,
          status: "failed",
        },
        environmentId: failed.environmentId,
        ordinal: 0,
        runId: failed.initial.run!.id,
        threadId: failed.thread.id,
        type: "run.failed",
      }),
      runnerBootId: failed.runnerBootId,
      runnerId: failed.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2Fail.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
  });

  it("defers restart steers during starting, activates a single restart on run.started, and allows joining a queued replacement", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-starting-restart", {
      phase: "starting-bound",
      steering: false,
      capabilities: ["filesystem", "attempts-v1"],
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-starting-restart-m2");
    const m3 = await queued(f, "steer-starting-restart-m3");

    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-starting-restart-2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    const s3 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-starting-restart-3",
      messageId: m3.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s2.command?.type).toBe("run.restart");
    expect(s2.command?.payload).toMatchObject({ deferred: true, messageId: m2.message.id });
    expect(s3.command?.payload).toMatchObject({ deferred: true, messageId: m3.message.id });
    expect(s2.revokedGrants).toEqual([]);
    expect(s3.revokedGrants).toEqual([]);

    // Deferred restarts are held while `starting`.
    const pendingBeforeStart = await store.listPendingCommands();
    expect(pendingBeforeStart.map(({ id }) => id)).not.toContain(s2.command!.id);
    expect(pendingBeforeStart.map(({ id }) => id)).not.toContain(s3.command!.id);
    expect(await store.claimCommand(s2.command!.id, "restart-disp")).toBeNull();

    // `run.started` confirms M1, keeps M2/M3 `claimed`, activates ONE pending `run.restart`,
    // supersedes Attempt 1, and revokes Attempt 1's grant.
    const started = await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    expect(started.revokedGrants).toHaveLength(1);
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "state"])
        .where("messageId", "in", [f.initial.message.id, m2.message.id, m3.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: f.initial.message.id, state: "delivered" },
      { messageId: m2.message.id, state: "claimed" },
      { messageId: m3.message.id, state: "claimed" },
    ]);
    await expect(
      database
        .selectFrom("commands")
        .select(["id", "status", "payload"])
        .where("id", "in", [s2.command!.id, s3.command!.id])
        .orderBy("createdAt", "asc")
        .execute(),
    ).resolves.toEqual([
      {
        id: s2.command!.id,
        status: "pending",
        payload: {
          bindingGeneration: f.bindingGeneration,
          messageId: m2.message.id,
          runId,
          threadId: f.thread.id,
          type: "run.restart",
        },
      },
      {
        id: s3.command!.id,
        status: "succeeded",
        payload: {
          bindingGeneration: f.bindingGeneration,
          messageId: m3.message.id,
          runId,
          threadId: f.thread.id,
          type: "run.restart",
        },
      },
    ]);
    expect((await store.listPendingCommands()).map(({ id }) => id)).toContain(s2.command!.id);
    await store.claimCommand(s2.command!.id, "restart-disp");
    await store.succeedCommand(s2.command!.id);

    // Attempt 1 ends -> Run returns to `queued` with `bindingGeneration === null`.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    // Steering M4 while Attempt 2 is `queued` (`bindingGeneration === null`) joins cleanly with no bogus interrupt.
    const m4 = await queued(f, "steer-starting-restart-m4");
    const s4 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-starting-restart-4",
      messageId: m4.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s4.command?.type).toBe("run.restart");
    expect(s4.command?.status).toBe("succeeded");

    const replacementExecute = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(replacementExecute.id, "restart-disp-2");
    const replacementContext = await store.loadRunDispatchContext(replacementExecute.id);
    expect(replacementContext.inputs.map(({ id }) => id)).toEqual([
      m2.message.id,
      m3.message.id,
      m4.message.id,
    ]);
    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "steer-starting-restart-lease-2",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 2,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "state"])
        .where("messageId", "in", [m2.message.id, m3.message.id, m4.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: m2.message.id, state: "delivered" },
      { messageId: m3.message.id, state: "delivered" },
      { messageId: m4.message.id, state: "delivered" },
    ]);

    // Stop (`run.interrupt`) is never blocked by a deferred `run.restart`, and failing before start requeues it.
    const stopped = await fixture("steer-starting-restart-stop", {
      phase: "starting-bound",
      steering: false,
      capabilities: ["filesystem", "attempts-v1"],
    });
    const mStop = await queued(stopped, "steer-starting-restart-stop-m2");
    await store.steerThreadInput({
      expectedRunId: stopped.initial.run!.id,
      idempotencyKey: "steer-starting-restart-stop-steer",
      messageId: mStop.message.id,
      requestedBy: stopped.userId,
      threadId: stopped.thread.id,
    });
    const interrupt = await store.enqueueRunnerControl({
      idempotencyKey: "steer-starting-restart-stop-int",
      requestedBy: stopped.userId,
      runId: stopped.initial.run!.id,
      threadId: stopped.thread.id,
      type: "run.interrupt",
    });
    expect(await store.claimCommand(interrupt.command.id, "stop-disp")).toMatchObject({
      command: { id: interrupt.command.id, type: "run.interrupt", status: "dispatched" },
    });
    await store.commitRunnerEvent({
      environmentId: stopped.environmentId,
      event: pendingEvent({
        bindingGeneration: stopped.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: stopped.environmentId,
        ordinal: 0,
        runId: stopped.initial.run!.id,
        threadId: stopped.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: stopped.runnerBootId,
      runnerId: stopped.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", mStop.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
  });

  it("preserves batched and parked pre-start steers across pre-start broken-session recovery", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-prestart-recovery", {
      phase: "queued",
      steering: true,
    });
    const runId = f.initial.run!.id;
    // Mark the provider session as having a prior native reference so broken-session recovery engages.
    const initialRun = await database
      .selectFrom("runs")
      .select("providerSessionId")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("providerSessions")
      .set({ providerSessionReference: "dead-native-session" })
      .where("id", "=", initialRun.providerSessionId!)
      .execute();

    // M2 joins while `queued` (`batchedInExecute`).
    const m2 = await queued(f, "steer-prestart-recovery-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-prestart-recovery-2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await store.claimCommand(f.initial.command!.id, "recovery-disp-1");
    const binding1 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "recovery-lease-1",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    // M3 steers while `starting` (parked native `run.steer`).
    const m3 = await queued(f, "steer-prestart-recovery-m3");
    const s3 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-prestart-recovery-3",
      messageId: m3.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });

    // Attempt 1 fails pre-start with `harness_session_broken` -> transparent Attempt 2 recovery!
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding1.bindingGeneration,
        data: {
          code: "harness_session_broken",
          message: "Native session file disappeared",
          retryable: false,
          status: "failed",
        },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.failed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    // Both M2 and M3 remain claimed on the Run with pending commands.
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "runId", "state"])
        .where("messageId", "in", [m2.message.id, m3.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: m2.message.id, runId, state: "claimed" },
      { messageId: m3.message.id, runId, state: "claimed" },
    ]);

    const recoveryExecute = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(recoveryExecute.id, "recovery-disp-2");
    const recoveryContext = await store.loadRunDispatchContext(recoveryExecute.id);
    // Attempt 2's initial execute batch carries [M1, M2] and excludes M3!
    expect(recoveryContext.inputs.map(({ id }) => id)).toEqual([
      f.initial.message.id,
      m2.message.id,
    ]);
    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "recovery-lease-2",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    // Attempt 2's `run.started` delivers M1 & M2, succeeds s2, and unblocks s3 for dispatch!
    await expect(
      database
        .selectFrom("commands")
        .select(["id", "status"])
        .where("id", "in", [s2.command!.id, s3.command!.id])
        .orderBy("createdAt", "asc")
        .execute(),
    ).resolves.toEqual([
      { id: s2.command!.id, status: "succeeded" },
      { id: s3.command!.id, status: "pending" },
    ]);
    expect(await store.claimCommand(s3.command!.id, "recovery-disp-2")).toMatchObject({
      command: { id: s3.command!.id, status: "dispatched" },
    });
  });

  it("does not deadlock request.respond behind a parked native steer and delivers the steer once the run resumes", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-parked-live-request", {
      phase: "starting-bound",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-parked-live-request-m2");
    const steer = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-parked-live-request-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    if (!steer.command) throw new Error("Expected parked native steer command");

    // Run starts and immediately opens a live Request before the parked steer is claimed.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const request = PendingRequestSchema.parse({
      callId: "call-parked-steer",
      cancellationReason: null,
      createdAt: new Date().toISOString(),
      id: createId("request"),
      kind: "harness.approval",
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: runId,
      originatingThreadId: f.thread.id,
      payload: { kind: "harness.approval" },
      presentation: {
        detail: "Confirm action",
        kind: "choice",
        options: [{ hint: "confirm", id: "yes", label: "Yes" }],
        title: "Continue?",
      },
      requestedBy: f.userId,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { request },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "request.opened",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    // While waiting on the Request, the parked steer cannot be claimed.
    expect(await store.claimCommand(steer.command.id, "req-deadlock-disp")).toBeNull();

    // User answers the Request; `request.respond` must bypass the pending parked steer.
    const answer = await store.enqueueRunnerControl({
      expectedRevision: (await store.requests.revision(request.id))!,
      idempotencyKey: "steer-parked-live-request-answer",
      requestId: request.id,
      requestedBy: f.userId,
      response: { kind: "choice", optionId: "yes" },
      runId,
      sealedResponse: {
        envelope: Buffer.from("encrypted-response"),
        keyVersion: 1,
        requestFingerprint: "hmac-sha256-v1:1:steer-parked-live-request",
      },
      threadId: f.thread.id,
      type: "request.respond",
    });
    const claimedAnswer = await store.claimCommand(answer.command.id, "req-deadlock-disp");
    expect(claimedAnswer).toMatchObject({
      command: { id: answer.command.id, status: "dispatched", type: "request.respond" },
    });
    await store.succeedCommand(answer.command.id);

    // Run resumes `running`, and the parked steer is now claimable and loadable.
    await expect(
      database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", runId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "running" });
    expect(await store.claimCommand(steer.command.id, "req-deadlock-disp")).toMatchObject({
      command: { id: steer.command.id, status: "dispatched", type: "run.steer" },
    });
    const loaded = await store.loadSteerDispatchInput(steer.command.id);
    expect(loaded.message.id).toBe(m2.message.id);
    expect(loaded.run.id).toBe(runId);
    await store.succeedCommand(steer.command.id);
    await expect(
      database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "delivered" });
  });

  it("does not suppress Attempt 2 restart when Attempt 1 restart ACK is still dispatched", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-stale-restart-ack", {
      capabilities: ["filesystem", "attempts-v1", "steer-answer-v1"],
      phase: "running",
      purpose: "voice",
      steering: false,
    });
    const runId = f.initial.run!.id;

    // Attempt 1 (gen 1) receives M2 -> queues gen-1 `run.restart` and claims it without ACKing.
    const m2 = await queued(f, "steer-stale-restart-m2");
    const gen1Restart = await database
      .selectFrom("commands")
      .select(["id", "payload", "status"])
      .where("runId", "=", runId)
      .where("type", "=", "run.restart")
      .executeTakeFirstOrThrow();
    expect(gen1Restart.status).toBe("pending");
    expect(gen1Restart.payload).toMatchObject({
      bindingGeneration: f.bindingGeneration,
      messageId: m2.message.id,
    });
    await store.claimCommand(gen1Restart.id, "stale-ack-disp-1");

    // Attempt 1 finishes (`run.interrupted`) BEFORE gen-1's restart ACK commits.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    // Attempt 2 starts (`starting`, gen 2), and conversational M3 arrives during Attempt 2 startup.
    const exec2 = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(exec2.id, "stale-ack-disp-2");
    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "stale-ack-lease-2",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    const m3 = await queued(f, "steer-stale-restart-m3");

    // Attempt 2 emits `run.started` while gen-1 `run.restart` is STILL `dispatched`.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 2,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    // Gen-2's `run.restart` MUST be `pending` with gen 2, NOT falsely `succeeded`!
    const gen2Restart = await database
      .selectFrom("commands")
      .select(["id", "payload", "status"])
      .where("runId", "=", runId)
      .where("type", "=", "run.restart")
      .where("id", "!=", gen1Restart.id)
      .executeTakeFirstOrThrow();
    expect(gen2Restart).toMatchObject({
      payload: expect.objectContaining({
        bindingGeneration: binding2.bindingGeneration,
        messageId: m3.message.id,
      }),
      status: "pending",
    });

    // Once the stale gen-1 ACK arrives, gen-2's restart claims cleanly.
    await store.succeedCommand(gen1Restart.id);
    expect(await store.claimCommand(gen2Restart.id, "stale-ack-disp-3")).toMatchObject({
      command: { id: gen2Restart.id, status: "dispatched", type: "run.restart" },
    });
  });

  it("preserves steer order and avoids false unknown when returnRunToQueue retries a starting run", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;

    // (a) M1 enters `starting`, M2 parks as native steer, `retryCommand` returns M1 to `queued`,
    //     then M3 steers -> M3 MUST park behind M2 (never jump ahead via `batchedInExecute`).
    const ordered = await fixture("steer-retry-order", {
      phase: "starting-bound",
      steering: true,
    });
    const orderedRunId = ordered.initial.run!.id;
    const m2 = await queued(ordered, "steer-retry-order-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: orderedRunId,
      idempotencyKey: "steer-retry-order-s2",
      messageId: m2.message.id,
      requestedBy: ordered.userId,
      threadId: ordered.thread.id,
    });
    await store.retryCommand(
      ordered.initial.command!.id,
      new Error("Runner refused before start"),
      { provenNotStarted: true },
    );
    await expect(
      database
        .selectFrom("runs")
        .select(["bindingGeneration", "status"])
        .where("id", "=", orderedRunId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ bindingGeneration: null, status: "queued" });

    const m3 = await queued(ordered, "steer-retry-order-m3");
    const s3 = await store.steerThreadInput({
      expectedRunId: orderedRunId,
      idempotencyKey: "steer-retry-order-s3",
      messageId: m3.message.id,
      requestedBy: ordered.userId,
      threadId: ordered.thread.id,
    });
    expect(
      (s3.command?.payload as Record<string, unknown> | undefined)?.batchedInExecute,
    ).toBeUndefined();

    // Re-claim `run.execute`: initial batch must stay `[M1]` only (never `[M1, M3]` ahead of `M2`).
    await store.claimCommand(ordered.initial.command!.id, "retry-order-disp-2");
    const retriedBatch = await store.loadRunDispatchContext(ordered.initial.command!.id);
    expect(retriedBatch.inputs.map(({ id }) => id)).toEqual([ordered.initial.message.id]);

    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: ordered.harness.id,
      leaseTokenHash: "retry-order-lease-2",
      runnerBootId: ordered.runnerBootId,
      runnerId: ordered.runnerId,
      runId: orderedRunId,
      threadId: ordered.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: ordered.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "running" },
        environmentId: ordered.environmentId,
        ordinal: 0,
        runId: orderedRunId,
        threadId: ordered.thread.id,
        type: "run.started",
      }),
      runnerBootId: ordered.runnerBootId,
      runnerId: ordered.runnerId,
    });
    // Strict FIFO control order: M3 cannot overtake M2.
    expect(await store.claimCommand(s3.command!.id, "retry-order-disp-2")).toBeNull();
    expect(await store.claimCommand(s2.command!.id, "retry-order-disp-2")).toMatchObject({
      command: { id: s2.command!.id, status: "dispatched" },
    });
    await store.succeedCommand(s2.command!.id);
    expect(await store.claimCommand(s3.command!.id, "retry-order-disp-2")).toMatchObject({
      command: { id: s3.command!.id, status: "dispatched" },
    });

    // (b) M2 joins while `queued` (`batchedInExecute`), execute binds then retries as proven not started,
    //     then the Run fails before re-binding -> M2 cleanly requeues to `pending` (NOT `unknown`).
    const retried = await fixture("steer-retry-batched-fail", { phase: "queued", steering: true });
    const retriedRunId = retried.initial.run!.id;
    const mBatched = await queued(retried, "steer-retry-batched-m2");
    const sBatched = await store.steerThreadInput({
      expectedRunId: retriedRunId,
      idempotencyKey: "steer-retry-batched-s2",
      messageId: mBatched.message.id,
      requestedBy: retried.userId,
      threadId: retried.thread.id,
    });
    expect(sBatched.command?.payload).toMatchObject({ batchedInExecute: true });
    await store.claimCommand(retried.initial.command!.id, "retry-batched-disp-1");
    await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: retried.harness.id,
      leaseTokenHash: "retry-batched-lease-1",
      runnerBootId: retried.runnerBootId,
      runnerId: retried.runnerId,
      runId: retriedRunId,
      threadId: retried.thread.id,
    });
    await store.retryCommand(retried.initial.command!.id, new Error("Aborted before wire send"), {
      provenNotStarted: true,
    });
    await store.claimCommand(retried.initial.command!.id, "retry-batched-disp-2");
    await store.failCommand(retried.initial.command!.id, "Failed before second binding");
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", mBatched.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", sBatched.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "failed" });
  });

  it("never lets refuseSteer(pendingOnly) or connection cleanup requeue a bound batchedInExecute steer", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-batched-disconnect-guard", { phase: "queued", steering: true });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-batched-disconnect-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-batched-disconnect-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    if (!s2.command) throw new Error("Expected batched steer command");
    await store.claimCommand(f.initial.command!.id, "batched-guard-disp");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "batched-guard-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });

    // Attach a revoked connection lineage to verify connectionAttempts excludes batched steers.
    const connections = new AgentConnectionStore(database);
    const created = await connections.create({
      accessMode: "full-access",
      clientName: "Batched steer disconnect check",
      expiresAt: new Date(Date.now() + 60_000),
      label: "Batched steer disconnect check",
      resource: "https://test-host.invalid",
      userId: f.userId,
    });
    await connections.connect(created.id, { accessHash: randomUUID() });
    await database
      .updateTable("threadInputs")
      .set({ connectionId: created.id })
      .where("messageId", "=", f.initial.message.id)
      .execute();
    await database
      .updateTable("runs")
      .set({
        admittedAccessMode: "full-access",
        admittedGrantRevision: 0,
        connectionId: created.id,
      })
      .where("id", "=", runId)
      .execute();
    await connections.revoke(f.userId, created.id);
    const attempts = await connectionAttempts(database, created.id);
    expect(
      attempts.some((a) => (a.kind === "run" || a.kind === "run-attempt") && a.id === runId),
    ).toBe(true);
    expect(attempts.some((a) => a.kind === "steer" && a.id === s2.command!.id)).toBe(false);

    // Defensive guard in `settleSteer` also refuses to touch a `batchedInExecute` steer.
    await refuseSteer(database, s2.command.id, "Connection narrowed", undefined, true);
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId, state: "claimed", steerCommandId: s2.command.id });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", s2.command.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "pending" });

    // `run.started` delivers the batched steer normally.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "delivered" });
  });

  it("allows direct cross-task policy: steer from an agent Run whose ID sorts after the target queued Run without lock-order violation", async ({
    storeFixture,
  }) => {
    const { fixture, store, database } = storeFixture;
    const first = await fixture("steer-cross-task-a", { phase: "queued", steering: true });
    const second = await fixture("steer-cross-task-b", { phase: "queued", steering: true });

    // Pick whichever Run ID sorts first as the target (queued) and the larger ID as the caller (running)
    // so `targetRun.id < callerRun.id` is guaranteed on every execution.
    const [target, caller] =
      first.initial.run!.id < second.initial.run!.id ? [first, second] : [second, first];
    await store.claimCommand(caller.initial.command!.id, "cross-task-caller-disp");
    const callerBinding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: caller.harness.id,
      leaseTokenHash: "cross-task-caller-lease",
      runnerBootId: caller.runnerBootId,
      runnerId: caller.runnerId,
      runId: caller.initial.run!.id,
      threadId: caller.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: caller.environmentId,
      event: pendingEvent({
        bindingGeneration: callerBinding.bindingGeneration,
        data: { status: "running" },
        environmentId: caller.environmentId,
        ordinal: 0,
        runId: caller.initial.run!.id,
        threadId: caller.thread.id,
        type: "run.started",
      }),
      runnerBootId: caller.runnerBootId,
      runnerId: caller.runnerId,
    });

    expect(target.initial.run!.id < caller.initial.run!.id).toBe(true);
    const steered = await store.enqueueThreadInput({
      authority: {
        accessMode: caller.thread.accessMode,
        kind: "run",
        scope: {
          bindingGeneration: callerBinding.bindingGeneration,
          environmentId: caller.environmentId,
          requestedBy: caller.userId,
          runId: caller.initial.run!.id,
          runnerBootId: caller.runnerBootId,
          runnerId: caller.runnerId,
          threadId: caller.thread.id,
        },
        userId: caller.userId,
      },
      content: [{ text: "Cross-task steer into queued run", type: "text" }],
      idempotencyKey: "cross-task-direct-steer-queued",
      policy: "steer",
      requestedBy: caller.userId,
      source: {
        kind: "agent",
        runId: caller.initial.run!.id,
      },
      threadId: target.thread.id,
    });
    expect(steered.command).toMatchObject({
      payload: {
        batchedInExecute: true,
        messageId: steered.message.id,
        runId: target.initial.run!.id,
        threadId: target.thread.id,
        type: "run.steer",
      },
      status: "pending",
      type: "run.steer",
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state"])
        .where("messageId", "=", steered.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: target.initial.run!.id, state: "claimed" });
  });

  it("activates deferred restarts on Attempt 2 startup and suppresses activation when Stop races run.started", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;

    // (a) Deferred restart during Attempt 2's `starting` phase activates on Attempt 2's `run.started`.
    const f = await fixture("steer-attempt2-deferred", {
      capabilities: ["filesystem", "attempts-v1"],
      phase: "running",
      steering: false,
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-attempt2-deferred-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-attempt2-deferred-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await store.claimCommand(s2.command!.id, "attempt2-def-disp-1");
    await store.succeedCommand(s2.command!.id);
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const exec2 = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(exec2.id, "attempt2-def-disp-2");
    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "attempt2-def-lease-2",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    // Steer M3 while Attempt 2 is `starting` -> parks as `deferred` restart.
    const m3 = await queued(f, "steer-attempt2-deferred-m3");
    const s3 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-attempt2-deferred-s3",
      messageId: m3.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s3.command?.payload).toMatchObject({ deferred: true, messageId: m3.message.id });

    // Attempt 2 emits `run.started`: M2 delivers, M3 activates for gen 2 and creates Attempt 3.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 2,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "state"])
        .where("messageId", "in", [m2.message.id, m3.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: m2.message.id, state: "delivered" },
      { messageId: m3.message.id, state: "claimed" },
    ]);
    await expect(
      database
        .selectFrom("commands")
        .select(["payload", "status"])
        .where("id", "=", s3.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      payload: {
        bindingGeneration: binding2.bindingGeneration,
        messageId: m3.message.id,
        runId,
        threadId: f.thread.id,
        type: "run.restart",
      },
      status: "pending",
    });

    // (b) Stop racing `run.started` suppresses deferred restart activation and requeues M2 on interrupt.
    const raced = await fixture("steer-stop-races-started", {
      capabilities: ["filesystem", "attempts-v1"],
      phase: "starting-bound",
      steering: false,
    });
    const racedRunId = raced.initial.run!.id;
    const mRaced = await queued(raced, "steer-stop-races-started-m2");
    const sRaced = await store.steerThreadInput({
      expectedRunId: racedRunId,
      idempotencyKey: "steer-stop-races-started-s2",
      messageId: mRaced.message.id,
      requestedBy: raced.userId,
      threadId: raced.thread.id,
    });
    await store.enqueueRunnerControl({
      idempotencyKey: "steer-stop-races-started-int",
      requestedBy: raced.userId,
      runId: racedRunId,
      threadId: raced.thread.id,
      type: "run.interrupt",
    });
    // `run.started` arrives after Stop was recorded: must NOT activate deferred restart or supersede!
    await store.commitRunnerEvent({
      environmentId: raced.environmentId,
      event: pendingEvent({
        bindingGeneration: raced.bindingGeneration,
        data: { status: "running" },
        environmentId: raced.environmentId,
        ordinal: 0,
        runId: racedRunId,
        threadId: raced.thread.id,
        type: "run.started",
      }),
      runnerBootId: raced.runnerBootId,
      runnerId: raced.runnerId,
    });
    await expect(
      database
        .selectFrom("commands")
        .select(["payload", "status"])
        .where("id", "=", sRaced.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      payload: expect.objectContaining({ deferred: true }),
      status: "pending",
    });
    await expect(
      database
        .selectFrom("runAttempts")
        .select(["ordinal", "status"])
        .where("runId", "=", racedRunId)
        .execute(),
    ).resolves.toEqual([{ ordinal: 1, status: "current" }]);

    // Subsequent `run.interrupted` cleanly requeues M2 back to `pending`.
    await store.commitRunnerEvent({
      environmentId: raced.environmentId,
      event: pendingEvent({
        bindingGeneration: raced.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: raced.environmentId,
        ordinal: 1,
        runId: racedRunId,
        threadId: raced.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: raced.runnerBootId,
      runnerId: raced.runnerId,
    });
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", mRaced.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
  });

  it("preserves steer and conversation order when retrying a steer_restart replacement attempt", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;

    // (a) Task thread: M2 restarts Attempt 1 -> Attempt 2 claims (`attempts: 1`), M3 parks as deferred,
    //     Attempt 2 retries (`provenNotStarted: true`) -> M4 MUST park as deferred behind M3 (M2 -> M3 -> M4).
    const f = await fixture("steer-retry-replacement-order", {
      capabilities: ["filesystem", "attempts-v1"],
      phase: "running",
      steering: false,
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-retry-replacement-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-retry-replacement-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await store.claimCommand(s2.command!.id, "retry-repl-disp-1");
    await store.succeedCommand(s2.command!.id);
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const exec2 = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(exec2.id, "retry-repl-disp-2");
    // Steer M3 while Attempt 2 is `starting` -> deferred for Attempt 3.
    const m3 = await queued(f, "steer-retry-replacement-m3");
    const s3 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-retry-replacement-s3",
      messageId: m3.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s3.command?.payload).toMatchObject({ deferred: true, messageId: m3.message.id });

    // Retry Attempt 2's execute -> returns to `queued`, with `attempts = 1` (batch frozen!).
    await store.retryCommand(exec2.id, new Error("Runner busy"), { provenNotStarted: true });
    // Steer M4 while Attempt 2 is `queued` again -> MUST park as `deferred` behind M3, NOT join Attempt 2.
    const m4 = await queued(f, "steer-retry-replacement-m4");
    const s4 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-retry-replacement-s4",
      messageId: m4.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s4.command?.payload).toMatchObject({ deferred: true, messageId: m4.message.id });

    // Re-claim Attempt 2 -> carries ONLY [M2] (never [M2, M4] ahead of M3!).
    await store.claimCommand(exec2.id, "retry-repl-disp-3");
    const attempt2Context = await store.loadRunDispatchContext(exec2.id);
    expect(attempt2Context.inputs.map(({ id }) => id)).toEqual([m2.message.id]);

    // Attempt 2 starts -> M2 delivers, M3 & M4 activate for Attempt 3 in exact order [M3, M4].
    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "retry-repl-lease-2",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 2,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    await store.claimCommand(s3.command!.id, "retry-repl-disp-3");
    await store.succeedCommand(s3.command!.id);
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding2.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: 3,
        runId,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const exec3 = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(exec3.id, "retry-repl-disp-4");
    const attempt3Context = await store.loadRunDispatchContext(exec3.id);
    expect(attempt3Context.inputs.map(({ id }) => id)).toEqual([m3.message.id, m4.message.id]);

    // (b) Conversational thread: re-claiming a retried replacement (`attempts === 2`) does not
    //     let `claimConversationBatch` pull a newer follow-up ahead of parked deferred steers.
    const conv = await fixture("steer-retry-replacement-conv", {
      capabilities: ["filesystem", "attempts-v1", "steer-answer-v1"],
      phase: "running",
      purpose: "voice",
      steering: false,
    });
    const convRunId = conv.initial.run!.id;
    const cm2 = await queued(conv, "steer-retry-repl-conv-m2");
    const convRestart = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", convRunId)
      .where("type", "=", "run.restart")
      .executeTakeFirstOrThrow();
    await store.claimCommand(convRestart.id, "retry-conv-disp-1");
    await store.succeedCommand(convRestart.id);
    await store.commitRunnerEvent({
      environmentId: conv.environmentId,
      event: pendingEvent({
        bindingGeneration: conv.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: conv.environmentId,
        ordinal: 1,
        runId: convRunId,
        threadId: conv.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: conv.runnerBootId,
      runnerId: conv.runnerId,
    });
    const convExec2 = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", convRunId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(convExec2.id, "retry-conv-disp-2");
    const cm3 = await queued(conv, "steer-retry-repl-conv-m3");
    await store.steerThreadInput({
      expectedRunId: convRunId,
      idempotencyKey: "steer-retry-repl-conv-s3",
      messageId: cm3.message.id,
      requestedBy: conv.userId,
      threadId: conv.thread.id,
    });
    await store.retryCommand(convExec2.id, new Error("Runner busy"), { provenNotStarted: true });
    // Newer conversational follow-up arrives while Attempt 2 is back in `queued`.
    const cm4 = await queued(conv, "steer-retry-repl-conv-m4");
    await store.claimCommand(convExec2.id, "retry-conv-disp-3");
    const convAttempt2 = await store.loadRunDispatchContext(convExec2.id);
    expect(convAttempt2.inputs.map(({ id }) => id)).toEqual([cm2.message.id]);
    await expect(
      database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", cm4.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "pending" });
  });

  it("includes batchedInExecute steers in lost-run recovery context while excluding parked standalone steers", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-lost-run-recovery", {
      phase: "queued",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const runRow = await database
      .selectFrom("runs")
      .select("providerSessionId")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("providerSessions")
      .set({ providerSessionReference: "existing-native-session" })
      .where("id", "=", runRow.providerSessionId!)
      .execute();

    // M2 joins initial `run.execute` batch while `queued`.
    const m2 = await queued(f, "steer-lost-run-recovery-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-lost-run-recovery-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await store.claimCommand(f.initial.command!.id, "lost-rec-disp-1");
    await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "lost-rec-lease-1",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    // M3 parks as standalone native steer while `starting` (never entered `run.execute`).
    const m3 = await queued(f, "steer-lost-run-recovery-m3");
    const s3 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-lost-run-recovery-s3",
      messageId: m3.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });

    // Runner reconnects on a new boot without this Run before `run.started` -> `recoverLostRunTransaction`.
    await store.attachRunnerExecutions({
      dispatchingRunIds: [],
      executions: [],
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: `rbt_${randomUUID()}`,
      runnerId: f.runnerId,
    });

    // Recovery incident message quotes M1 AND batched M2, and omits parked M3.
    const recoveryExecute = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(recoveryExecute.id, "lost-rec-disp-2");
    const recoveryContext = await store.loadRunDispatchContext(recoveryExecute.id);
    const incidentText = JSON.stringify(recoveryContext.inputs);
    expect(incidentText).toContain(f.initial.message.id);
    expect(incidentText).toContain(m2.message.id);
    expect(incidentText).not.toContain(m3.message.id);

    // Batched M2 preserves its uncertain (`unknown`) receipt; parked M3 cleanly requeues to `pending`.
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["messageId", "runId", "state"])
        .where("messageId", "in", [m2.message.id, m3.message.id])
        .orderBy("queueRank", "asc")
        .execute(),
    ).resolves.toEqual([
      { messageId: m2.message.id, runId, state: "unknown" },
      { messageId: m3.message.id, runId: null, state: "pending" },
    ]);
    await expect(
      database
        .selectFrom("commands")
        .select(["id", "status"])
        .where("id", "in", [s2.command!.id, s3.command!.id])
        .orderBy("createdAt", "asc")
        .execute(),
    ).resolves.toEqual([
      { id: s2.command!.id, status: "unknown" },
      { id: s3.command!.id, status: "failed" },
    ]);
  });

  it("requeues a batchedInExecute steer cleanly when pre-handoff connection cleanup finalizes the Run locally", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-pre-handoff-disconnect", {
      phase: "queued",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const connections = new AgentConnectionStore(database);
    const created = await connections.create({
      accessMode: "full-access",
      clientName: "Pre-handoff disconnect check",
      expiresAt: new Date(Date.now() + 60_000),
      label: "Pre-handoff disconnect check",
      resource: "https://test-host.invalid",
      userId: f.userId,
    });
    await connections.connect(created.id, { accessHash: randomUUID() });
    await database
      .updateTable("threadInputs")
      .set({ connectionId: created.id })
      .where("messageId", "=", f.initial.message.id)
      .execute();
    await database
      .updateTable("runs")
      .set({
        admittedAccessMode: "full-access",
        admittedGrantRevision: 0,
        connectionId: created.id,
      })
      .where("id", "=", runId)
      .execute();

    // Promote M2 into the queued connection-owned Run (`batchedInExecute: true`).
    const m2 = await queued(f, "steer-pre-handoff-disconnect-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-pre-handoff-disconnect-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s2.command?.payload).toMatchObject({ batchedInExecute: true });

    // Claim & bind execute WITHOUT stamping `recordConnectionRunHandoff` (`admittedGrantRevision` stays null).
    await store.claimCommand(f.initial.command!.id, "pre-handoff-disp");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "pre-handoff-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });

    // Disconnect and issue generation-fenced connection cleanup interrupt -> `endsHere` finalizes locally.
    await connections.revoke(f.userId, created.id);
    const interrupted = await store.enqueueRunnerControl({
      expectedBindingGeneration: binding.bindingGeneration,
      idempotencyKey: "steer-pre-handoff-disconnect-int",
      requestedBy: f.userId,
      runId,
      stop: { bootId: f.runnerBootId, id: createId("command") },
      threadId: f.thread.id,
      type: "run.interrupt",
    });
    expect(interrupted.command.status).toBe("succeeded");

    // Because handoff never occurred, M2 and its command MUST NOT be marked `unknown`.
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", s2.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "failed" });
  });

  it("prevents simultaneous dispatched controls when node.stop bypasses an older pending steer", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-node-stop-fence", {
      phase: "running",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const attempt = await database
      .selectFrom("runAttempts")
      .select("id")
      .where("runId", "=", runId)
      .where("status", "=", "current")
      .executeTakeFirstOrThrow();
    const nodeId = createId("executionNode");
    await database
      .insertInto("executionNodes")
      .values({
        attemptId: attempt.id,
        effort: null,
        endedAt: null,
        id: nodeId,
        kind: "subagent",
        model: null,
        nativeRef: `native:${nodeId}`,
        originCallId: null,
        parentNodeId: null,
        phaseIndex: null,
        phases: sql`'[]'::jsonb`,
        prompt: null,
        result: null,
        runId,
        sessionRef: null,
        startedAt: new Date(),
        status: "running",
        stopSupported: true,
        title: "Subagent",
      })
      .execute();

    // Older pending steer (T=1), newer pending node.stop (T=2).
    const m2 = await queued(f, "steer-node-stop-fence-m2");
    const steer = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-node-stop-fence-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    const stop = await enqueueNodeStop(database, {
      idempotencyKey: "steer-node-stop-fence-stop",
      nodeId,
      requestedBy: f.userId,
      runId,
      threadId: f.thread.id,
    });

    // Claim newer `node.stop` first (allowed to bypass pending steer).
    expect(await store.claimCommand(stop.command.id, "node-stop-disp")).toMatchObject({
      command: { id: stop.command.id, status: "dispatched", type: "node.stop" },
    });
    // While `node.stop` is dispatched, older `run.steer` MUST NOT also become dispatched!
    expect(await store.claimCommand(steer.command!.id, "node-stop-disp")).toBeNull();

    // Once `node.stop` settles, the older `run.steer` claims cleanly.
    await store.succeedCommand(stop.command.id);
    expect(await store.claimCommand(steer.command!.id, "node-stop-disp")).toMatchObject({
      command: { id: steer.command!.id, status: "dispatched", type: "run.steer" },
    });
  });

  it("wakes parked native steers when provider request.cancelled returns a waiting Run to running", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-request-cancelled-wake", {
      phase: "starting-bound",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-request-cancelled-wake-m2");
    const steer = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-request-cancelled-wake-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "running" },
        environmentId: f.environmentId,
        ordinal: 0,
        runId,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const request = PendingRequestSchema.parse({
      callId: "call-cancel-wake",
      cancellationReason: null,
      createdAt: new Date().toISOString(),
      id: createId("request"),
      kind: "harness.approval",
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: runId,
      originatingThreadId: f.thread.id,
      payload: { kind: "harness.approval" },
      presentation: {
        detail: "Confirm",
        kind: "choice",
        options: [{ hint: "confirm", id: "yes", label: "Yes" }],
        title: "Continue?",
      },
      requestedBy: f.userId,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { request },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "request.opened",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    expect(await store.claimCommand(steer.command!.id, "cancel-wake-disp")).toBeNull();

    // Provider cancels the live Request -> Run returns to `running` and MUST emit `executionCommandsChanged`.
    const reactions: string[] = [];
    const unsubscribe = installPersonalMutationHooks(database, {
      onFailure(error) {
        throw error;
      },
      react(reaction) {
        reactions.push(reaction.type);
      },
      wake() {},
    });
    try {
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data: { reason: "source-closed", requestId: request.id },
          environmentId: f.environmentId,
          ordinal: 2,
          runId,
          threadId: f.thread.id,
          type: "request.cancelled",
        }),
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
      });
    } finally {
      unsubscribe();
    }
    expect(reactions).toContain("executionCommandsChanged");
    await expect(
      database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", runId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "running" });
    expect(await store.claimCommand(steer.command!.id, "cancel-wake-disp")).toMatchObject({
      command: { id: steer.command!.id, status: "dispatched", type: "run.steer" },
    });
  });

  it("requeues a bound batchedInExecute steer cleanly when failCommand proves the Run never started", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-fail-proven-not-started", {
      phase: "queued",
      steering: true,
    });
    const runId = f.initial.run!.id;
    const m2 = await queued(f, "steer-fail-proven-not-started-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-fail-proven-not-started-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s2.command?.payload).toMatchObject({ batchedInExecute: true });

    await store.claimCommand(f.initial.command!.id, "fail-proven-disp");
    await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "fail-proven-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });

    await store.failCommand(
      f.initial.command!.id,
      "Runner refused before starting",
      "activation-input",
      "dispatch_failed",
      { provenNotStarted: true },
    );

    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", s2.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "failed" });
  });

  it("requeues a replacement restart steer cleanly when pre-handoff connection cleanup ends Attempt 2 locally", async ({
    storeFixture,
  }) => {
    const { fixture, queued, store, database } = storeFixture;
    const f = await fixture("steer-replacement-pre-handoff", {
      capabilities: ["filesystem", "attempts-v1"],
      phase: "running",
      steering: false,
    });
    const runId = f.initial.run!.id;
    const connections = new AgentConnectionStore(database);
    const created = await connections.create({
      accessMode: "full-access",
      clientName: "Replacement pre-handoff check",
      expiresAt: new Date(Date.now() + 60_000),
      label: "Replacement pre-handoff check",
      resource: "https://test-host.invalid",
      userId: f.userId,
    });
    await connections.connect(created.id, { accessHash: randomUUID() });
    await database
      .updateTable("threadInputs")
      .set({ connectionId: created.id })
      .where("messageId", "=", f.initial.message.id)
      .execute();
    await database
      .updateTable("runs")
      .set({
        admittedAccessMode: "full-access",
        admittedGrantRevision: 0,
        connectionId: created.id,
      })
      .where("id", "=", runId)
      .execute();

    // Steer M2 into running Attempt 1 -> queues Attempt 2 (`steer_restart`).
    const m2 = await queued(f, "steer-replacement-pre-handoff-m2");
    const s2 = await store.steerThreadInput({
      expectedRunId: runId,
      idempotencyKey: "steer-replacement-pre-handoff-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(s2.command?.type).toBe("run.restart");
    await store.claimCommand(s2.command!.id, "repl-pre-handoff-disp-1");
    await store.succeedCommand(s2.command!.id);
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    // Claim and bind Attempt 2 WITHOUT stamping `recordConnectionRunHandoff` (`admittedGrantRevision` is null).
    const exec2 = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(exec2.id, "repl-pre-handoff-disp-2");
    const binding2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "repl-pre-handoff-lease-2",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });

    // Disconnect and issue generation-fenced connection cleanup interrupt -> `endsHere` finalizes locally.
    await connections.revoke(f.userId, created.id);
    const interrupted = await store.enqueueRunnerControl({
      expectedBindingGeneration: binding2.bindingGeneration,
      idempotencyKey: "steer-replacement-pre-handoff-int",
      requestedBy: f.userId,
      runId,
      stop: { bootId: f.runnerBootId, id: createId("command") },
      threadId: f.thread.id,
      type: "run.interrupt",
    });
    expect(interrupted.command.status).toBe("succeeded");

    // Attempt 2 was proven unsent before handoff, so M2 MUST cleanly requeue (NOT become `unknown`).
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
  });

  it.for([
    { failure: undefined, ends: { failure: null, status: "interrupted" } },
    {
      failure: "The AI engine could not be started.",
      ends: {
        failure: expect.objectContaining({ message: "The AI engine could not be started." }),
        status: "failed",
      },
    },
  ])(
    "ends a call that cannot wait for another try, saying why when the Host failed ($failure)",
    async ({ ends, failure }, { storeFixture }) => {
      const { database, fixture, store } = storeFixture;
      const f = await fixture("voice-retry", { phase: "queued" });
      const call = await store.startVoiceCall({
        environmentId: f.environmentId,
        harnessInstanceId: f.harness.id,
        ownerId: f.userId,
        sessionId: randomUUID(),
      });
      if (call.busy) throw new Error("Expected idle voice thread");
      const execute = await database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", call.runId)
        .where("type", "=", "run.execute")
        .executeTakeFirstOrThrow();
      await store.claimCommand(execute.id, "voice-retry");
      await store.retryCommand(execute.id, new Error("private"), {
        failure,
        provenNotStarted: true,
      });
      await expect(
        database
          .selectFrom("runs")
          .select(["failure", "status"])
          .where("id", "=", call.runId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual(ends);
    },
  );

  it("requeues a batchedInExecute steer cleanly when retrying a bound voice Run with provenNotStarted", async ({
    storeFixture,
  }) => {
    const { fixture, store, database } = storeFixture;
    const f = await fixture("steer-voice-retry-proven-not-started", {
      phase: "queued",
      steering: true,
    });
    const call = await store.startVoiceCall({
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      ownerId: f.userId,
      sessionId: randomUUID(),
    });
    if (call.busy) throw new Error("Expected idle voice thread");
    const voiceExecute = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", call.runId)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow();

    // Queue and steer M2 into the queued voice Run (`batchedInExecute: true`).
    const m2 = await store.enqueueThreadInput({
      content: [{ text: "Voice batched follow-up", type: "text" }],
      idempotencyKey: "steer-voice-retry-m2",
      policy: "queue",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: call.threadId,
    });
    const s2 = await store.steerThreadInput({
      expectedRunId: call.runId,
      idempotencyKey: "steer-voice-retry-s2",
      messageId: m2.message.id,
      requestedBy: f.userId,
      threadId: call.threadId,
    });
    expect(s2.command?.payload).toMatchObject({ batchedInExecute: true });

    await store.claimCommand(voiceExecute.id, "voice-retry-disp");
    await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: "voice-retry-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId: call.runId,
      threadId: call.threadId,
    });

    await store.retryCommand(voiceExecute.id, new Error("Runner refused voice run"), {
      provenNotStarted: true,
    });

    await expect(
      database
        .selectFrom("threadInputs")
        .select(["runId", "state", "steerCommandId"])
        .where("messageId", "=", m2.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ runId: null, state: "pending", steerCommandId: null });
    await expect(
      database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", s2.command!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "failed" });
  });
});
function pendingEvent<T extends PendingAgentEvent>(input: Omit<T, "emittedAt">): T {
  return {
    ...input,
    emittedAt: new Date().toISOString(),
  } as T;
}
