import { EnvironmentIdSchema, ThreadFolderSchema, ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";
import { ImageUrlSchema } from "./assets.js";
import { FileSearchResultSchema, fileSearchQueryMax } from "./home-files.js";
import {
  FileSourceSchema,
  FileResourceSchema,
  FileResourceViewSchema,
  LegacyFileResourceViewSchema,
} from "./file-sources.js";

export const transcriptFilePreviewMaxBytes = 512 * 1024;
export const transcriptFileContentMaxBytes = 32 * 1024 * 1024;
export const TranscriptFileOpenInputSchema = z.strictObject({
  threadId: ThreadIdSchema.nullable(),
  source: FileSourceSchema,
});
/** Files of a task's folder by name, or of the folder a task not started yet would work in. */
export const FileSearchInputSchema = z.strictObject({
  place: z.union([
    z.strictObject({ threadId: ThreadIdSchema }),
    z.strictObject({ environmentId: EnvironmentIdSchema, folder: ThreadFolderSchema.optional() }),
  ]),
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
