import { createHash } from "node:crypto";
import { createId, type ArtifactContentPart } from "@opensteer/core";
import { AttachmentStore } from "@opensteer/database";
import {
  describeStore,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { CommandService, KeyedAdmissionQueue, RunnerRegistry } from "@opensteer/orchestration";
import { HarnessInstanceCatalogSchema, type RunnerDescriptor } from "@opensteer/protocol";
import { expect } from "vitest";
import { ThreadService } from "./thread-service.js";

/** The person's app at a Home whose computer sleeps, with what it said of its engine before. */
async function sleeping(
  fixture: StoreFixture,
  { platform, acceptsImages }: { readonly platform: string; readonly acceptsImages: boolean },
) {
  const { store, database } = fixture;
  const f = await fixture.createRunFixture("sleeping-attachment");
  const catalog = testReadyHarnessCatalog(f.harnessInstance.id);
  if (catalog.status !== "ready") throw new Error("Expected a ready model list");
  await store.recordHarnessCatalogs({
    catalogs: [
      HarnessInstanceCatalogSchema.parse({
        ...catalog,
        models: catalog.models.map((model) => ({ ...model, acceptsImages })),
      }),
    ],
    environmentId: f.environmentId,
    expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
  });
  const agents: RunnerDescriptor["modules"]["agents"] = {
    environmentIds: [f.environmentId],
    harnessDrivers: [
      {
        driverKind: f.harnessInstance.driverKind,
        accessModes: ["approval-required"],
        readiness: "configured",
        sources: [],
        messageAttachments: {
          nativeImages: {
            maxBytes: 1_000_000,
            maxPixels: 1_000_000,
            mediaTypes: ["image/jpeg"],
            steering: true,
          },
        },
      },
    ],
  };
  const runners = new RunnerRegistry({
    hooks: {
      authorize: async () => undefined,
      onEvent: async (_identity, event) => event.ordinal,
    },
  });
  runners.seedPersistedSleep([
    { runnerId: f.runnerId, generation: 1, asleepSince: new Date(), platform, agents },
  ]);
  const threads = new ThreadService({
    store,
    commands: new CommandService({
      store,
      admission: new KeyedAdmissionQueue({
        maxInFlight: 8,
        maxQueuedBytes: 1024 * 1024,
        maxQueuedCommands: 100,
      }),
      onExecutionQueued: () => {},
    }),
    runners,
    placeContext: {} as never,
    browser: {} as never,
  });
  const attachments = new AttachmentStore(database);
  const upload = async (name: string, mediaType: string): Promise<ArtifactContentPart> => {
    const { id } = await attachments.reserve({
      idempotencyKey: name,
      mediaType,
      name,
      sizeBytes: 5,
      uploaderId: f.userId,
    });
    await attachments.complete({
      attachmentId: id,
      install: async () => undefined,
      sha256: createHash("sha256").update("hello").digest("hex"),
      uploaderId: f.userId,
    });
    return { artifactId: id, mediaType, name, sizeBytes: 5, type: "artifact" };
  };
  const send = (file: ArtifactContentPart, threadId = f.threadId) =>
    threads.sendMessage(
      { kind: "person", userId: f.userId },
      {
        type: "thread.sendMessage",
        delivery: "queue",
        threadId,
        content: [{ type: "text", text: "What is this?" }, file],
        idempotencyKey: createId("command"),
      },
    );
  /** What waits for the computer: the coordinator asks for its wake for exactly this. */
  const waiting = async () => (await store.listPendingCommands()).map((command) => command.type);
  return { f, threads, upload, send, waiting };
}

describeStore("a person's message with a file to a sleeping computer", (it) => {
  it("is queued with its photo or file, as a new task's first message too", async ({
    storeFixture,
  }) => {
    const { f, threads, upload, send, waiting } = await sleeping(storeFixture, {
      platform: "linux",
      acceptsImages: true,
    });
    await threads.start(
      { kind: "person", userId: f.userId },
      {
        type: "thread.start",
        content: [{ type: "text", text: "What is this?" }, await upload("photo.jpg", "image/jpeg")],
        environmentId: f.environmentId,
        execution: {
          accessMode: "approval-required",
          harnessInstanceId: f.harnessInstance.id,
          modelSelection: testModelSelection,
        },
        idempotencyKey: createId("command"),
        title: "Photo",
      },
    );
    expect(await waiting()).toEqual(["run.execute"]);
    await send(await upload("report.pdf", "application/pdf"));
    expect(await waiting()).toEqual(["run.execute", "run.execute"]);
  });

  it("is refused where the computer last said its model reads no images", async ({
    storeFixture,
  }) => {
    const { upload, send, waiting } = await sleeping(storeFixture, {
      platform: "linux",
      acceptsImages: false,
    });
    await expect(send(await upload("photo.jpg", "image/jpeg"))).rejects.toMatchObject({
      code: "conflict",
      message: "The selected model does not accept images",
    });
    expect(await waiting()).toEqual([]);
  });

  it("is refused on a sleeping Mac as before", async ({ storeFixture }) => {
    const { upload, send, waiting } = await sleeping(storeFixture, {
      platform: "macos",
      acceptsImages: true,
    });
    await expect(send(await upload("photo.jpg", "image/jpeg"))).rejects.toMatchObject({
      code: "conflict",
      message: "The selected Runner has not confirmed attachment delivery support",
    });
    expect(await waiting()).toEqual([]);
  });
});
