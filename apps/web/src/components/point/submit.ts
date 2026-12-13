import {
  pointBody,
  pointImageName,
  pointPlaces,
  pointTasks,
  type PointSelection,
} from "@opensteer/client/composer-shelf";
import { clientScopeKey, type ClientScope } from "@opensteer/client/connections";
import {
  assertMessageLogin,
  hostMessageOutbox,
  mutationIdempotencyKey,
  stageAttachment,
  taskList,
  type ExecutionSelection,
  type HostClient,
} from "@opensteer/client/host";
import {
  messageTextPartMaxLength,
  type ArtifactContentPart,
  type ThreadAccessMode,
} from "@opensteer/core";
import { sendMessageCommand, storageUnavailable } from "../../host/message-outbox.js";
import type { ShellContext } from "../app-shell.js";
import { artifactPart } from "../attachments/attachment-parts.js";
import { composerDraftKey, composerDrafts } from "../composer-drafts.js";

/** A frozen area (an image) or explicitly confirmed text, local until Send. */
export type Picked = PointSelection<Blob>;
type ImagePick = Picked & { readonly image: Blob };
export const hasImage = (pick: Picked): pick is ImagePick => pick.image !== undefined;
export type Destination =
  { threadId: string } | { selection: ExecutionSelection; accessMode: ThreadAccessMode };

/** One local draft, including the reservation keys for a retry. A pick itself
 * opens no task, changes no regular draft, and makes no attachment request. */
export function pointDraft(client: HostClient, scope: ClientScope) {
  const draftId = crypto.randomUUID();
  const reservations = new Map<string, string>();
  const attempts = new Map<string, string>();
  let saved = false;
  let sending = false;
  const controller = new AbortController();
  const { signal } = controller;
  const current = () => {
    signal.throwIfAborted();
    assertMessageLogin(scope, client.connection.getSnapshot().scope);
  };
  const discard = () => {
    if (clientScopeKey(scope) !== clientScopeKey(client.connection.getSnapshot().scope)) return;
    for (const id of reservations.values()) void client.discardAttachment(id).catch(() => {});
    reservations.clear();
  };

  async function stage(picked: ImagePick): Promise<ArtifactContentPart> {
    current();
    const file = await stageAttachment(client, {
      attachmentId: reservations.get(picked.id) ?? null,
      deploymentId: scope.deploymentId,
      mediaType: picked.image.type,
      name: pointImageName(picked.label, picked.image.type === "image/png" ? "png" : "jpg"),
      onReserved: (id) => {
        current();
        reservations.set(picked.id, id);
      },
      reservationKey: "point:" + picked.id,
      signal,
      sizeBytes: picked.image.size,
      source: picked.image,
    });
    current();
    return artifactPart(file);
  }

  return {
    get savedDraftId() {
      return saved ? draftId : null;
    },
    dispose() {
      controller.abort();
      if (!sending) discard();
    },
    /**
     * Sends the picks with the question. Selected text travels as Markdown
     * quotes ahead of it, attributed only when the person included sources;
     * only pictures are uploaded.
     */
    async send(
      picks: readonly Picked[],
      question: string,
      to: Destination,
      start: ShellContext["createThreadAndSend"],
      includeSources = false,
    ): Promise<string> {
      const outbox = hostMessageOutbox(client);
      if (!outbox) throw storageUnavailable();
      if (sending || saved) throw new Error("This selection has already been submitted.");
      sending = true;
      const unsubscribe = client.connection.subscribe(() => {
        if (clientScopeKey(client.connection.getSnapshot().scope) !== clientScopeKey(scope))
          controller.abort();
      });
      try {
        const assertCurrent = () => {
          current();
          if (
            "threadId" in to &&
            !pointTasks(taskList(client.getSnapshot())).some((row) => row.threadId === to.threadId)
          )
            throw new Error("Choose an available personal task.");
        };
        assertCurrent();
        const { body, exceedsMaxLength } = pointBody(
          picks,
          question,
          includeSources,
          messageTextPartMaxLength,
        );
        if (exceedsMaxLength) {
          throw new Error("This message is too long. Shorten your question or remove a quote.");
        }
        const images = picks.filter(hasImage);
        const attachments: ArtifactContentPart[] = [];
        for (const pick of images) attachments.push(await stage(pick));
        assertCurrent();
        const places = pointPlaces(picks);
        const request = JSON.stringify([to, body, places, attachments]);
        const idempotencyKey = attempts.get(request) ?? mutationIdempotencyKey("message");
        attempts.set(request, idempotencyKey);
        const message = { body, places, attachments, idempotencyKey };
        if ("threadId" in to) {
          // This is an independent message. Preserve any unsent reply in the task.
          await outbox.enqueue(sendMessageCommand(to.threadId, message), {
            expectedLogin: scope,
            assertCurrent,
          });
          for (const pick of picks) reservations.delete(pick.id);
          return to.threadId;
        }

        // After Send, a new task uses the same recoverable draft and journal as
        // Home. A lost create reply resumes there with the original creation key.
        const draftKey = composerDraftKey(
          { deploymentId: scope.deploymentId, userId: scope.viewerId },
          { kind: "task", draftId },
        );
        const submitted = await composerDrafts.transaction((store) => {
          assertCurrent();
          if (
            !store.update(draftKey, {
              text: body,
              places,
              files: attachments.map((part, i) => ({
                mediaType: part.mediaType,
                name: part.name,
                sizeBytes: images[i]!.image.size,
                part,
              })),
            })
          )
            throw storageUnavailable();
          return store.durableDraft(draftKey);
        });
        if (!submitted?.revision) throw storageUnavailable();
        saved = true;
        for (const pick of picks) reservations.delete(pick.id);
        assertCurrent();
        const thread = await start(message, to.selection, to.accessMode, {
          draftKey,
          draftRevision: submitted.revision,
          confirmLegacy: false,
          scope,
        });
        await composerDrafts.finishTaskStart(
          draftKey,
          thread.draftGeneration,
          submitted,
          thread.preserveDraft,
        );
        return thread.id;
      } finally {
        unsubscribe();
        sending = false;
        if (signal.aborted) discard();
      }
    },
  };
}
