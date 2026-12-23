import { createId, type ArtifactContentPart, type RequestId, type UserId } from "@opensteer/core";
import { expect } from "vitest";
import { AttachmentStore } from "./attachment-store.js";
import "./connection.js";
import {
  describeStore,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "./store.integration.test-support.js";

type Started = Awaited<ReturnType<StoreFixture["startRunFixture"]>>;

const hello = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

async function upload(
  attachments: AttachmentStore,
  uploaderId: UserId,
  key: string,
): Promise<ArtifactContentPart> {
  const reserved = await attachments.reserve({
    idempotencyKey: `answer-upload-${key}`,
    mediaType: "image/jpeg",
    name: `${key}.jpg`,
    sizeBytes: 5,
    uploaderId,
  });
  await attachments.complete({
    attachmentId: reserved.id,
    install: async () => undefined,
    sha256: hello,
    uploaderId,
  });
  return {
    artifactId: reserved.id,
    mediaType: "image/jpeg",
    name: `${key}.jpg`,
    sizeBytes: 5,
    type: "artifact",
  };
}

async function ask(store: StoreFixture["store"], fixture: Started, attachments = true) {
  const { request } = await store.requests.create({
    callId: `passport-${attachments}`,
    kind: "person.question",
    mode: "durable",
    originatingRunId: fixture.run.id,
    originatingThreadId: fixture.thread.id,
    requestedBy: fixture.userId,
    requiredActor: "requester",
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: "Passport photo",
      fields: [
        {
          ...(attachments ? { attachments: true as const } : {}),
          custom: true,
          id: "passport",
          multiSelect: false,
          prompt: "Attach a clear photo of your passport's data page",
          secret: false,
        },
      ],
    },
  });
  return request;
}

async function revision(store: StoreFixture["store"], requestId: RequestId): Promise<string> {
  const current = await store.requests.revision(requestId);
  if (current === null) throw new Error("The question has no revision.");
  return current;
}

describeStore("Answer attachments", (it) => {
  it("binds an answer's files to its question, and hands them to the asking task's next input", async ({
    storeFixture: { store, database, startRunFixture },
  }) => {
    const attachments = new AttachmentStore(database);
    const fixture = await startRunFixture("answer-files");
    const request = await ask(store, fixture);
    const passport = await upload(attachments, fixture.userId, "passport");
    const recordedCatalog = testReadyHarnessCatalog(fixture.harnessInstance.id);
    await store.recordHarnessCatalogs({
      catalogs: [recordedCatalog],
      environmentId: fixture.environmentId,
      expectedRevisions: new Map([
        [fixture.harnessInstance.id, fixture.harnessInstance.runtimeRevision],
      ]),
    });
    const validated: unknown[] = [];
    const answered = await store.requests.answerPersonQuestion({
      expectedRevision: await revision(store, request.id),
      requestId: request.id,
      resolvedBy: fixture.userId,
      response: { kind: "form", answers: {}, attachments: { passport: [passport] } },
      validateAttachments: (parts, selection) => validated.push({ parts, selection }),
    });
    expect(answered.request).toMatchObject({
      status: "fulfilled",
      response: { attachments: { passport: [passport] } },
    });
    expect(validated).toEqual([
      {
        parts: [passport],
        selection: expect.objectContaining({
          harnessInstanceId: fixture.harnessInstance.id,
          // Judges a photo while the task's computer sleeps.
          recordedCatalog: expect.objectContaining({ status: "ready" }),
          steering: false,
        }),
      },
    ]);
    const bound = await attachments.get(passport.artifactId);
    expect(bound).toMatchObject({
      messageId: null,
      requestId: request.id,
      threadId: fixture.thread.id,
    });

    // The answer owns the file now: it cannot be discarded, expired or sent in a message.
    await expect(
      attachments.discard({ attachmentId: passport.artifactId, uploaderId: fixture.userId }),
    ).rejects.toMatchObject({ code: "conflict" });
    await database
      .updateTable("attachments")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where("id", "=", passport.artifactId)
      .execute();
    expect((await attachments.expireUnbound(10)).map(({ id }) => id)).not.toContain(
      passport.artifactId,
    );
    await expect(
      store.enqueueThreadInput({
        content: [{ type: "text", text: "Here it is again" }, passport],
        idempotencyKey: "resend-answer-file",
        policy: "queue",
        requestedBy: fixture.userId,
        source: { kind: "human" },
        threadId: fixture.thread.id,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Only the continuation of the Run that asked can carry it.
    const continuation = (sourceRunId: typeof fixture.run.id, idempotencyKey: string) =>
      store.enqueueThreadInput({
        content: [{ type: "text", text: "The person answered your question." }, passport],
        idempotencyKey,
        policy: "queue",
        requestedBy: fixture.userId,
        source: {
          cause: "request-resolved",
          kind: "platform",
          referenceId: request.id,
          sourceRunId,
        },
        threadId: fixture.thread.id,
      });
    await expect(continuation(createId("run"), "continue-other-run")).rejects.toMatchObject({
      code: "forbidden",
    });
    const delivered = await continuation(fixture.run.id, "continue-asking-run");
    const claimed = await attachments.get(passport.artifactId);
    expect(claimed?.messageId).toBe(delivered.message.id);
    expect(claimed?.requestId).toBe(request.id);
  });

  it("refuses files a question does not take, or that are not the person's finished uploads", async ({
    storeFixture: { store, database, startRunFixture },
  }) => {
    const attachments = new AttachmentStore(database);
    const fixture = await startRunFixture("answer-files-refused");
    const textOnly = await ask(store, fixture, false);
    const photo = await upload(attachments, fixture.userId, "photo");
    const answer = async (requestId: typeof textOnly.id, part: ArtifactContentPart) =>
      store.requests.answerPersonQuestion({
        expectedRevision: await revision(store, requestId),
        requestId,
        resolvedBy: fixture.userId,
        response: { kind: "form", answers: {}, attachments: { passport: [part] } },
      });
    await expect(answer(textOnly.id, photo)).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("does not take files"),
    });

    const taking = await ask(store, fixture);
    const unfinished = await attachments.reserve({
      idempotencyKey: "answer-upload-unfinished",
      mediaType: "image/jpeg",
      name: "unfinished.jpg",
      sizeBytes: 5,
      uploaderId: fixture.userId,
    });
    await expect(
      answer(taking.id, {
        artifactId: unfinished.id,
        mediaType: "image/jpeg",
        name: "unfinished.jpg",
        sizeBytes: 5,
        type: "artifact",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(answer(taking.id, { ...photo, name: "renamed.jpg" })).rejects.toMatchObject({
      code: "conflict",
    });
    // A refused answer leaves the question open and the file free.
    expect(await store.requests.get(taking.id)).toMatchObject({ status: "pending" });
    expect(await attachments.get(photo.artifactId)).toMatchObject({ requestId: null });
    // The engine's AI cannot take it: the answer is refused whole.
    await expect(
      store.requests.answerPersonQuestion({
        expectedRevision: await revision(store, taking.id),
        requestId: taking.id,
        resolvedBy: fixture.userId,
        response: { kind: "form", answers: {}, attachments: { passport: [photo] } },
        validateAttachments: () => {
          throw new Error("This AI cannot read images.");
        },
      }),
    ).rejects.toThrow("This AI cannot read images.");
    expect(await attachments.get(photo.artifactId)).toMatchObject({ requestId: null });
  });
});
