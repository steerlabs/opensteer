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
  startedTask,
  taskList,
  type ExecutionSelection,
  type HostClient,
} from "@opensteer/client/host";
import {
  messageTextPartMaxLength,
  type ArtifactContentPart,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  sendMessageCommand,
  startTaskCommand,
  storageUnavailable,
} from "../../host/message-outbox.js";
import { artifactPart } from "../attachments/attachment-parts.js";

/** A frozen area (an image) or explicitly confirmed text, local until Send. */
export type Picked = PointSelection<Blob>;
type ImagePick = Picked & { readonly image: Blob };
export const hasImage = (pick: Picked): pick is ImagePick => pick.image !== undefined;
export type Destination =
  { threadId: string } | { selection: ExecutionSelection; accessMode: ThreadAccessMode };

/** One local draft, including the reservation keys for a retry. A pick itself
 * opens no task, changes no regular draft, and makes no attachment request. */
export function pointDraft(client: HostClient, scope: ClientScope) {
  const reservations = new Map<string, string>();
  const attempts = new Map<string, string>();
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
    dispose() {
      controller.abort();
      if (!sending) discard();
    },
    /**
     * Sends the picks with the question. Selected text travels as attributed
     * Markdown quotes ahead of it, and each pick's source as a place reference
     * the agent may use or ignore; only pictures are uploaded. Resolves with the task, or null
     * for a new one this device still holds: offline, or refused.
     */
    async send(
      picks: readonly Picked[],
      question: string,
      to: Destination,
    ): Promise<string | null> {
      const outbox = hostMessageOutbox(client);
      if (!outbox) throw storageUnavailable();
      if (sending) throw new Error("This selection has already been submitted.");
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
        const { body, exceedsMaxLength } = pointBody(picks, question, messageTextPartMaxLength);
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
        // This is an independent message. Preserve any unsent reply in the task.
        const command =
          "threadId" in to
            ? sendMessageCommand(to.threadId, message)
            : startTaskCommand(message, to);
        await outbox.enqueue(command, { expectedLogin: scope, assertCurrent });
        for (const pick of picks) reservations.delete(pick.id);
        return "threadId" in to
          ? to.threadId
          : await startedTask(outbox, client.connection, idempotencyKey);
      } finally {
        unsubscribe();
        sending = false;
        if (signal.aborted) discard();
      }
    },
  };
}
