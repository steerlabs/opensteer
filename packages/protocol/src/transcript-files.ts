import { EnvironmentIdSchema, ThreadFolderSchema, ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";
import { ImageUrlSchema } from "./assets.js";
import {
  FilePieceReceiptSchema,
  FileRangeSchema,
  FileSearchResultSchema,
  filePieceShape,
  fileSearchQueryMax,
} from "./home-files.js";
import {
  FileSourceSchema,
  FileResourceSchema,
  FileResourceViewSchema,
  LegacyFileResourceViewSchema,
} from "./file-sources.js";

export const transcriptFilePreviewMaxBytes = 512 * 1024;
export const transcriptFileContentMaxBytes = 32 * 1024 * 1024;
export const pageAddressMaxLength = 4096;
export const pageAddressMaxCount = 50;
export const pageAddressMaxTotal = 16_384;
const PageLinksSchema = z.object({
  addresses: z
    .array(
      z
        .string()
        .max(pageAddressMaxLength)
        .regex(/^https?:\/\/[!-~]+$/u),
    )
    .max(pageAddressMaxCount)
    .refine(
      (addresses) =>
        addresses.reduce((sum, address) => sum + address.length, 0) <= pageAddressMaxTotal,
    ),
  more: z.number().int().min(0).max(transcriptFilePreviewMaxBytes),
  tooLong: z.boolean().optional(),
});
export type PageLinks = z.infer<typeof PageLinksSchema>;
export const TranscriptFileOpenInputSchema = z.strictObject({
  threadId: ThreadIdSchema.nullable(),
  source: FileSourceSchema,
});
/** A task's folder, or the one a task not started yet would work in. */
const FilePlaceSchema = z.union([
  z.strictObject({ threadId: ThreadIdSchema }),
  z.strictObject({ environmentId: EnvironmentIdSchema, folder: ThreadFolderSchema.optional() }),
]);
/** Files of a task's folder by name. */
export const FileSearchInputSchema = z.strictObject({
  place: FilePlaceSchema,
  query: z.string().max(fileSearchQueryMax),
});
export type FileSearchInput = z.infer<typeof FileSearchInputSchema>;
export const FileSearchAnswerSchema = z.discriminatedUnion("status", [
  z.object({ ...FileSearchResultSchema.shape, status: z.literal("ok") }),
  /** The computer the folder is on is away, asleep, or runs an Opensteer that cannot search. */
  z.object({ status: z.enum(["offline", "asleep", "update-required"]) }),
  /** There is no such folder there. */
  z.object({ status: z.literal("unavailable") }),
]);
export type FileSearchAnswer = z.infer<typeof FileSearchAnswerSchema>;
/**
 * One piece of a file for a task's folder, sent as the request's body; an empty body only asks how
 * much is there. A piece that does not belong where the file ends now is not taken: the answer says
 * where to go on, so a repeated one does no harm.
 */
export const FilePutInputSchema = z.strictObject({ ...filePieceShape, place: FilePlaceSchema });
export type FilePutInput = z.infer<typeof FilePutInputSchema>;
export const FilePutAnswerSchema = z.discriminatedUnion("status", [
  z.object({ ...FilePieceReceiptSchema.shape, status: z.literal("ok") }),
  z.object({
    status: z.enum(["offline", "asleep", "update-required", "unavailable", "disk-full"]),
  }),
]);
export type FilePutAnswer = z.infer<typeof FilePutAnswerSchema>;

const fileOpen = <T extends z.ZodType>(resource: T) =>
  z.discriminatedUnion("status", [
    z.object({ status: z.literal("unavailable"), offline: z.boolean().optional() }),
    z.object({
      status: z.literal("ok"),
      resource,
      name: z.string().min(1).max(4096),
      sizeBytes: z.number().int().nonnegative(),
      mediaType: z.string().min(1).max(255),
      preview: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("text"),
          text: z
            .string()
            .refine(
              (value) =>
                new TextEncoder().encode(value).byteLength <= transcriptFilePreviewMaxBytes,
            ),
          truncated: z.boolean(),
          pageLinks: PageLinksSchema.optional(),
        }),
        z.object({ kind: z.literal("image"), image: ImageUrlSchema }),
        z.object({ kind: z.literal("download") }),
      ]),
    }),
  ]);
export const TranscriptFileOpenSchema = fileOpen(FileResourceViewSchema);
const legacyFileOpen = fileOpen(LegacyFileResourceViewSchema);
export const fileOpenResponse = (input: TranscriptFileOpenInput) =>
  input.source.kind === "path" && input.source.runId ? TranscriptFileOpenSchema : legacyFileOpen;

export const TranscriptFileContentInputSchema = z.strictObject({
  threadId: ThreadIdSchema.nullable(),
  resource: FileResourceSchema,
  /** Only this part, of a file of any size: `sizeBytes` is then the part's. */
  range: FileRangeSchema.optional(),
});
export const TranscriptFileContentSchema = z.object({
  bytes: z
    .instanceof(Uint8Array)
    .refine((value) => value.byteLength <= transcriptFileContentMaxBytes),
  metadata: z.object({
    contentType: z.string().min(1).max(255),
    etag: z.string().min(1).max(255),
    modifiedAt: z.iso.datetime({ offset: true }).nullable(),
    sizeBytes: z.number().int().nonnegative().max(transcriptFileContentMaxBytes),
    truncated: z.literal(false),
  }),
});
export type TranscriptFileOpenInput = z.infer<typeof TranscriptFileOpenInputSchema>;
export type TranscriptFileOpen = z.infer<typeof TranscriptFileOpenSchema>;
export type TranscriptFileContentInput = z.infer<typeof TranscriptFileContentInputSchema>;
export type TranscriptFileContent = z.infer<typeof TranscriptFileContentSchema>;
