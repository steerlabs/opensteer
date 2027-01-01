import type { Attachment } from "@opensteer/core";
import { HostClientRequestError, type HostClient } from "./client.js";

/** A full Home disk can take the same attachment once the person makes room. */
export const attachmentDiskFullMessage =
  "Free up space on the computer running your Home, then try again.";

/** A finished unbound upload this close to its expiry is renewed before sending. */
export const attachmentExpiryMarginMs = 10 * 60_000;

/** When an unbound upload's reservation expires; a file already on a message never expires. */
export function attachmentReservationExpiry(
  attachment: Pick<Attachment, "expiresAt" | "messageId">,
): number | null {
  if (attachment.messageId) return null;
  const at = Date.parse(attachment.expiresAt);
  return Number.isFinite(at) ? at : null;
}

/** Whether an unbound upload reservation is expired or too close to expiry to send. */
export function isAttachmentReservationStale(
  expiresAt: number | null | undefined,
  now: number = Date.now(),
): boolean {
  return expiresAt != null && expiresAt <= now + attachmentExpiryMarginMs;
}

export interface StageAttachmentInput {
  readonly attachmentId: string | null;
  readonly mediaType: string;
  readonly name: string;
  readonly onReserved: (attachmentId: string) => void;
  readonly reservationKey: string;
  readonly signal: AbortSignal;
  readonly sizeBytes: number;
  readonly source: Blob;
  readonly deploymentId: string;
}

/** A finished upload nothing holds that the Host lets go of, or soon will. */
function hasEnded(attachment: Attachment): boolean {
  return (
    attachment.state === "deleting" ||
    (attachment.state === "ready" &&
      (attachment.requestId ?? null) === null &&
      isAttachmentReservationStale(attachmentReservationExpiry(attachment)))
  );
}

/** Reserve, upload, and reconcile one replayable source. A lost upload answer
 * keeps its reservation; only a missing or ended reservation gets a new key. */
export async function stageAttachment(
  client: HostClient,
  input: StageAttachmentInput,
): Promise<Attachment> {
  input.signal.throwIfAborted();
  if (input.source.size !== input.sizeBytes) throw new Error("The selected file changed.");
  let attachmentId = input.attachmentId;
  let reservationKey = input.reservationKey;
  if (attachmentId !== null) {
    try {
      const known = await client.getAttachment(attachmentId);
      input.signal.throwIfAborted();
      if (hasEnded(known)) {
        attachmentId = null;
        reservationKey = `attachment:replace:${input.attachmentId}`;
      } else {
        assertReservation(known, input, attachmentId);
        if (known.state === "ready") return known;
      }
    } catch (error) {
      if (!(error instanceof HostClientRequestError && error.status === 404)) throw error;
      attachmentId = null;
      // The old id is durable even if the replacement create reply is lost.
      // Repeating this key then recovers that same replacement reservation.
      reservationKey = `attachment:replace:${input.attachmentId}`;
    }
  }
  if (attachmentId === null) {
    const reserve = async (idempotencyKey: string) => {
      const answer = await client.createAttachment({
        idempotencyKey,
        mediaType: input.mediaType,
        name: input.name,
        sizeBytes: input.sizeBytes,
      });
      input.signal.throwIfAborted();
      return answer;
    };
    let reserved = await reserve(reservationKey);
    // A source asked for again after a restart uses its first key, whose upload may have ended.
    if (hasEnded(reserved)) reserved = await reserve(`attachment:replace:${reserved.id}`);
    assertReservation(reserved, input, reserved.id);
    attachmentId = reserved.id;
    input.onReserved(attachmentId);
    if (reserved.state === "ready") return reserved;
  }
  try {
    const uploaded = await client.uploadAttachment({
      attachmentId,
      signal: input.signal,
      source: input.source,
    });
    input.signal.throwIfAborted();
    assertReservation(uploaded, input, attachmentId);
    if (uploaded.state !== "ready") throw new Error("The upload did not finish. Try again.");
    return uploaded;
  } catch (error) {
    if (input.signal.aborted || error instanceof HostClientRequestError) throw error;
    const known = await client.getAttachment(attachmentId).catch(() => null);
    input.signal.throwIfAborted();
    if (known) {
      assertReservation(known, input, attachmentId);
      if (known.state === "ready") return known;
    }
    throw error;
  }
}

function assertReservation(
  attachment: Attachment,
  input: StageAttachmentInput,
  attachmentId: string,
): void {
  if (
    attachment.id !== attachmentId ||
    attachment.name !== input.name ||
    attachment.mediaType !== input.mediaType ||
    attachment.sizeBytes !== input.sizeBytes ||
    attachment.messageId !== null ||
    (attachment.requestId ?? null) !== null ||
    attachment.state === "deleting"
  ) {
    throw new HostClientRequestError({
      code: "conflict",
      message: "This file's upload reservation no longer matches the selected file.",
      status: 409,
    });
  }
}
