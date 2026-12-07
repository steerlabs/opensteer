import { AttachmentIdSchema, ReadyAttachmentSchema, attachmentMaxBytes } from "@opensteer/core";
import { z } from "zod";

/**
 * How long a client waits for a file transfer's response headers: an upload's
 * bytes go out before its answer can come back.
 */
export const fileTransferHeadersTimeoutMs = 120_000;

export const AttachmentReferenceInputSchema = z.strictObject({ attachmentId: AttachmentIdSchema });

export const AttachmentContentMetadataSchema = z.object({
  contentType: z.string().min(1).max(255),
  etag: z.string().min(1).max(255),
  modifiedAt: z.iso.datetime({ offset: true }).nullable(),
  sizeBytes: z.number().int().nonnegative().max(attachmentMaxBytes),
  truncated: z.literal(false),
});

export const AttachmentContentSchema = z.object({
  bytes: z.instanceof(Uint8Array),
  metadata: AttachmentContentMetadataSchema,
});

export const runAttachmentInventoryMaxEntries = 100;
export const RunAttachmentPlanSchema = z.strictObject({
  inventory: z.array(ReadyAttachmentSchema).max(runAttachmentInventoryMaxEntries),
  /** Whether the inventory contains every attachment admitted to this Run. */
  complete: z.boolean(),
});
export type RunAttachmentPlan = z.infer<typeof RunAttachmentPlanSchema>;
