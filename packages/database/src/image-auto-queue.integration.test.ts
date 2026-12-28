import { ofNoCompany } from "./company.test-support.js";
import { jsonValue } from "./store-primitives.js";
import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  recordTestDatabaseSetup,
} from "./test-database.test-support.js";
import { randomUUID } from "node:crypto";
import {
  HarnessIdSchema,
  ModelSelectionSchema,
  OpensteerError,
  ThreadAccessModeSchema,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  type PendingAgentEvent,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import { describe, expect, it as baseIt } from "vitest";
import { AttachmentStore } from "./attachment-store.js";
import { createDatabase, OpensteerStore } from "./index.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL of the database tests.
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

function pendingEvent<T extends PendingAgentEvent>(input: Omit<T, "emittedAt">): T {
  return {
    ...input,
    emittedAt: new Date().toISOString(),
  } as T;
}

integration.sequential("auto delivery with images when native steering is text-only", () => {
  async function createTestFixture() {
    const clone = await cloneTestDatabase("host");
    const databaseUrl = clone.url;
    const { database } = await ownTestDatabaseProducer(databaseUrl, async () => {
      const database = ofNoCompany(
        createDatabase({
          applicationName: "opensteer-image-auto-queue-test",
          connectionString: databaseUrl,
          maxConnections: 4,
        }),
      );
      return {
        database,
        close: () => database.destroy(),
      };
    });
    const store = new OpensteerStore(database, {});
    const attachments = new AttachmentStore(database);

    async function enrollRunner(input: {
      environmentId: EnvironmentId;
      runnerId: RunnerId;
      userId: UserId;
    }) {
      const descriptor: RunnerDescriptor = {
        bootId: `rbt_${randomUUID()}` as RunnerDescriptor["bootId"],
        capabilities: ["filesystem"],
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
                messageAttachments: {
                  nativeImages: {
                    maxBytes: 10_000_000,
                    maxPixels: 40_000_000,
                    mediaTypes: ["image/png"],
                    steering: false,
                  },
                },
                readiness: "configured",
                steering: true,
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

    async function fixture(suffix: string) {
      const personal = await personalFixtureOwner(database, databaseUrl);
      const { userId, runnerId, environmentId } = personal;
      await enrollRunner({ environmentId, runnerId, userId });
      const harness = await store.createHarnessInstance({
        config: { model: "test" },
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
      const { thread } = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: `thread-${suffix}`,
        modelSelection,
        title: `Thread ${suffix}`,
      });
      const initial = await store.enqueueThreadInput({
        content: [{ text: "Start work", type: "text" }],
        idempotencyKey: `${suffix}-initial`,
        policy: "queue",
        requestedBy: userId,
        source: { kind: "human" },
        threadId: thread.id,
      });
      if (!initial.command || !initial.run) throw new Error("Expected initial Run");
      const runnerBootId = `boot-${suffix}`;
      await store.claimCommand(initial.command.id, `${suffix}-dispatcher`);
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
      await store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: harness.id,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: `${suffix}-native`,
        runId: initial.run.id,
        runnerBootId,
        runnerId,
        threadId: thread.id,
      });
      await store.commitRunnerEvent({
        environmentId,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          data: { status: "running" },
          environmentId,
          ordinal: 0,
          runId: initial.run.id,
          threadId: thread.id,
          type: "run.started",
        }),
        runnerBootId,
        runnerId,
      });
      return {
        bindingGeneration: binding.bindingGeneration,
        environmentId,
        harness,
        initial,
        runnerBootId,
        runnerId,
        thread,
        userId,
      };
    }

    return Object.freeze({ attachments, database, fixture, store });
  }

  type StoreFixture = Awaited<ReturnType<typeof createTestFixture>>;
  const it = baseIt.extend<{ storeFixture: StoreFixture }>({
    storeFixture: async ({ task }, use) => {
      const started = performance.now();
      const fixture = await createTestFixture();
      recordTestDatabaseSetup(task, started);
      await use(fixture);
    },
  });

  it("queues an image sent with auto delivery behind a running turn instead of failing steer validation", async ({
    storeFixture,
  }) => {
    const { attachments, database, fixture, store } = storeFixture;
    const f = await fixture("image-auto-queue");
    const reserved = await attachments.reserve({
      idempotencyKey: "upload-screenshot",
      mediaType: "image/png",
      name: "selection.png",
      sizeBytes: 128,
      uploaderId: f.userId,
    });
    await attachments.complete({
      attachmentId: reserved.id,
      install: async () => undefined,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      uploaderId: f.userId,
    });

    const sentImage = await store.enqueueThreadInput({
      content: [
        { type: "text", text: "Look at this screenshot too" },
        {
          artifactId: reserved.id,
          mediaType: "image/png",
          name: "selection.png",
          sizeBytes: 128,
          type: "artifact",
        },
      ],
      idempotencyKey: "auto-image-while-running",
      policy: "auto",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: f.thread.id,
      validateNewAttachmentInput: (selection) => {
        if (selection.steering) {
          throw new OpensteerError({
            code: "conflict",
            message: "The selected AI engine does not support steering with images",
          });
        }
      },
    });

    expect(sentImage.disposition).toBe("pending");
    expect(sentImage.input).toMatchObject({
      policy: "queue",
      runId: null,
      state: "pending",
    });

    const queue = await store.getThreadInputQueue({
      requestedBy: f.userId,
      threadId: f.thread.id,
    });
    expect(queue.items).toMatchObject([
      {
        canSteer: false,
        message: { id: sentImage.message.id },
      },
    ]);

    await expect(
      store.steerThreadInput({
        expectedRunId: f.initial.run!.id,
        idempotencyKey: "explicit-steer-image",
        messageId: sentImage.message.id,
        requestedBy: f.userId,
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    const sentText = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Text-only follow-up still steers" }],
      idempotencyKey: "auto-text-while-running",
      policy: "auto",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: f.thread.id,
    });
    expect(sentText.disposition).toBe("steering");

    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "completed" },
        environmentId: f.environmentId,
        ordinal: 1,
        runId: f.initial.run!.id,
        threadId: f.thread.id,
        type: "run.completed",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    const nextRun = await database
      .selectFrom("runs")
      .select(["seedInputId", "status"])
      .where("threadId", "=", f.thread.id)
      .where("status", "=", "queued")
      .executeTakeFirst();
    expect(nextRun).toEqual({
      seedInputId: sentImage.message.id,
      status: "queued",
    });
  });
});
