import {
  AttachmentNameSchema,
  DeploymentIdSchema,
  RunIdSchema,
  EnvironmentIdSchema,
  ThreadFolderSchema,
  ToolOutputImageMediaTypeSchema,
  utf8ByteLength,
} from "@opensteer/core";
import {
  LocalDirectoryListingSchema,
  LocalFileMetadataSchema,
  LocalFileRevisionSchema,
  LocalPathSegmentBase64Schema,
  localFilesMaximumDirectoryOffset,
  localFilesMaximumPageEntries,
  localFilesMaximumReadBytes,
} from "@opensteer/shared/files/models";
import { z } from "zod";
import { uiBuildMaximumBytes } from "./ui-builds.js";
import { RunFileTransferSchema } from "./run-files.js";
import { RunnerConnectionFenceSchema } from "./runner-identity.js";

export const interfaceUpdateTimeoutMs = 15 * 60_000;
export const interfaceUpdateCapability = "interface-update-v1" as const;
export const agentHomeFilesCapability = "agent-home-files-v1" as const;
/** A file of any size crosses in pieces: `host.home-files.put`, and `range` of a download. */
export const filePiecesCapability = "file-pieces-v1" as const;
export const filePieceMaxBytes = 8 * 1_024 * 1_024;
export const FileRangeSchema = z.strictObject({
  length: z.number().int().min(1).max(filePieceMaxBytes),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type FileRange = z.infer<typeof FileRangeSchema>;
/** One piece of a file a person brings to a task's folder; `offset` is where it belongs. */
export const filePieceShape = {
  name: AttachmentNameSchema,
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  sizeBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  uploadId: z.uuid(),
};
export const FilePieceReceiptSchema = z.object({
  /** How much of the file is there: where to go on. */
  received: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** From the task's folder, with `/` on every platform, once the whole file is in it. */
  path: z.string().min(1).max(4_096).nullable(),
});
export type FilePieceReceipt = z.infer<typeof FilePieceReceiptSchema>;
export const homeFilesMaxBytes = 32 * 1_024 * 1_024;
export const homeFilesExportMaxBytes = 24 * 1_024 * 1_024;
export const homeFilesExportMaxFiles = 10_000;
export const homeFilesExportManifestMaxBytes = 2 * 1_024 * 1_024;
export const homeFilesOutputImageMaxBytes = homeFilesMaxBytes;
export const homeFilesMaxFrameBytes = 960 * 1_024;

/** The most bytes of Agent home's AGENTS.md a Run is given. */
export const agentInstructionsMaxBytes = 100 * 1024;
/** Agent home's AGENTS.md text: at most `agentInstructionsMaxBytes` bytes of UTF-8. */
export const AgentInstructionsTextSchema = z
  .string()
  .max(agentInstructionsMaxBytes)
  .refine((text) => utf8ByteLength(text) <= agentInstructionsMaxBytes, {
    message: `Agent home instructions exceed ${agentInstructionsMaxBytes} bytes`,
  });

export const HomeDirectoryIdentitySchema = z.strictObject({
  fileId: z.string().regex(/^(?:0|[1-9][0-9]*|[a-f0-9]{32})$/u),
  kind: z.enum(["posix", "windows"]),
  volumeId: z.string().regex(/^(0|[1-9][0-9]*)$/u),
});
export type HomeDirectoryIdentity = z.infer<typeof HomeDirectoryIdentitySchema>;

/** Fixed reasons keep filenames and operating-system errors off the wire. */
export const ReplyFolderResultSchema = z.union([
  z.strictObject({ savedId: z.uuid() }),
  z.strictObject({
    reason: z.enum(["missing", "size", "full", "unavailable"]),
  }),
]);
export type ReplyFolderResult = z.infer<typeof ReplyFolderResultSchema>;
const ForkFolderSchema = z.string().regex(/^Forks\/try-[a-f0-9]{32}$/u);
export const ReplyInventorySchema = z.array(
  z.union([ForkFolderSchema, z.string().regex(/^save-run_[a-f0-9-]{36}-[0-9]+$/u)]),
);
export const replyFoldersCapability = "reply-folders-v1" as const;
export const taskFilesCapability = "task-files-v1" as const;
/** Answers `host.home-files.search`. */
export const fileSearchCapability = "file-search-v1" as const;
// Only the Host chooses a task root, from the authorized Run. Clients send no root paths.
const TaskFileRootSchema = z.strictObject({
  kind: z.literal("task"),
  workspace: z.enum(["home", "away"]),
  folder: ThreadFolderSchema.optional(),
});
export const HomeFileRootKindSchema = z.union([
  // `interface-update`: what the main Runner built last for `host.home-files.interface`, in its own
  // folder, where no task writes.
  z.enum(["agent-home", "output-images", "interface-update"]),
  TaskFileRootSchema,
]);
export type HomeFileRootKind = z.infer<typeof HomeFileRootKindSchema>;

export const fileSearchQueryMax = 256;
/** Files and folders of a task's folder that a name search found, best first. */
export const FileSearchResultSchema = z.object({
  entries: z
    .array(
      z.object({
        kind: z.enum(["directory", "file"]),
        /** From the task's folder, with `/` on every platform. */
        path: z.string().min(1).max(4_096),
      }),
    )
    .max(50),
  /** The folder holds more than was looked through. */
  incomplete: z.boolean(),
});
export type FileSearchResult = z.infer<typeof FileSearchResultSchema>;
export type FoundFile = FileSearchResult["entries"][number];

export const HomeFileErrorCodeSchema = z.enum([
  "not_found",
  "conflict",
  "bad_request",
  "file_too_large",
  "revision_mismatch",
  "disk_full",
  "unavailable",
]);
export type HomeFileErrorCode = z.infer<typeof HomeFileErrorCodeSchema>;

export const HomeFileOutputImageExtensionSchema = z.enum([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "svg",
]);
export type HomeFileOutputImageExtension = z.infer<typeof HomeFileOutputImageExtensionSchema>;

/**
 * A main Runner that can take over Agent home from the Host when Opensteer moved to a computer
 * whose Agent home is on another machine (`agentHomeHandover` in the welcome), and give the Host
 * a copy of it for a later move (`host.home-files.pack`).
 */
export const agentHomeTransferCapability = "agent-home-transfer-v1" as const;
/** One move's Agent home handover: the same for every retry of it, new for the next move. */
export const AgentHomeSeedIdSchema = z.string().regex(/^ahs_[A-Za-z0-9_-]{16,96}$/u);
export type AgentHomeSeedId = z.infer<typeof AgentHomeSeedIdSchema>;
/**
 * In a welcome: the archive's Agent home waits on the Host, to be fetched once from
 * `agentHomeHandoverPath(seedId)` with the token and placed into an Agent home with nothing in it.
 */
export const AgentHomeHandoverOfferSchema = z.strictObject({
  seedId: AgentHomeSeedIdSchema,
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  /**
   * The archive whose move already brought Agent home to that computer (`receive-agent-home`):
   * there is nothing to fetch, only to put in place.
   */
  arrivedBy: z
    .string()
    .regex(/^arc_[0-9a-f-]{36}$/u)
    .optional(),
});
export type AgentHomeHandoverOffer = z.infer<typeof AgentHomeHandoverOfferSchema>;
export const agentHomeHandoverRoute = "/v1/runner/agent-home-handover/:seedId";
export const agentHomeHandoverPath = (seedId: AgentHomeSeedId): string =>
  `/v1/runner/agent-home-handover/${encodeURIComponent(seedId)}`;
/** The content type of a single file tree in the deployment archive's tar format. */
export const agentHomeTreeContentType = "application/x-opensteer-agent-home-tree";
/** At most this much of Agent home rides one `host.home-files.pack` part. */
export const agentHomePackPartBytes = 8 * 1_024 * 1_024;
/**
 * A Runner whose computer takes part in a move's copies: its Agent home goes ahead of a move away
 * from it (`host.home-files.copy`), and its app brings over what goes ahead of a move to it.
 */
export const agentHomeCopyCapability = "agent-home-copy-v1" as const;
/** Where a copy's target is: the last part it holds, and the chain of all until then. */
export const AgentHomeCopyPositionSchema = z.strictObject({
  part: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  chain: z.string().regex(/^[0-9a-f]{64}$/u),
});

/** The hosting Runner created and canonicalized Agent home and reports its root identity. */
export const RunnerAgentHomeReportSchema = z.strictObject({
  ...RunnerConnectionFenceSchema.shape,
  environmentId: EnvironmentIdSchema,
  path: z.string().min(1).max(4_096),
  rootIdentity: HomeDirectoryIdentitySchema,
  /** The handover the welcome offered is in this Agent home: placed now or earlier. */
  seedId: AgentHomeSeedIdSchema.optional(),
  type: z.literal("runner.agent-home.report"),
});
export type RunnerAgentHomeReport = z.infer<typeof RunnerAgentHomeReportSchema>;

const base = { ...RunnerConnectionFenceSchema.shape, requestId: z.uuid() };

export const HostHomeFileRequestSchema = z.discriminatedUnion("type", [
  // No path from a client and no file data in either direction.
  z.strictObject({
    ...base,
    type: z.literal("host.home-files.reply"),
    runId: RunIdSchema,
    bindingGeneration: z.number().int().positive(),
    folder: ForkFolderSchema,
  }),
  z.strictObject({
    ...base,
    type: z.literal("host.home-files.reply-clean"),
    remove: ReplyInventorySchema,
  }),
  z.strictObject({
    ...base,
    type: z.literal("host.home-files.interface"),
    custom: z.string().regex(/^[0-9a-f]{40}$/u),
    release: z.string().regex(/^[0-9a-f]{40}$/u),
  }),
  z.strictObject({
    ...base,
    expectedDirectoryRevision: LocalFileRevisionSchema.optional(),
    expectedRootScope: LocalFileRevisionSchema.optional(),
    limit: z.number().int().min(1).max(localFilesMaximumPageEntries),
    offset: z.number().int().min(0).max(localFilesMaximumDirectoryOffset),
    pathSegmentsBase64: z.array(LocalPathSegmentBase64Schema).max(256),
    root: HomeFileRootKindSchema.optional(),
    type: z.literal("host.home-files.list"),
  }),
  z.strictObject({
    ...base,
    expectedFileRevision: LocalFileRevisionSchema.optional(),
    expectedRootScope: LocalFileRevisionSchema.optional(),
    maxBytes: z.number().int().min(1).max(localFilesMaximumReadBytes),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    pathSegmentsBase64: z.array(LocalPathSegmentBase64Schema).min(1).max(256),
    root: HomeFileRootKindSchema.optional(),
    type: z.literal("host.home-files.read"),
  }),
  z.strictObject({
    ...base,
    root: TaskFileRootSchema.optional(),
    allowRelative: z.boolean().optional(),
    allowTilde: z.boolean().optional(),
    path: z.string().min(1).max(4_096),
    type: z.literal("host.home-files.resolve"),
  }),
  z.strictObject({
    ...base,
    query: z.string().max(fileSearchQueryMax),
    /** Agent home without one. */
    root: TaskFileRootSchema.optional(),
    type: z.literal("host.home-files.search"),
  }),
  z.strictObject({
    ...base,
    expectedFileRevision: LocalFileRevisionSchema.optional(),
    expectedRootScope: LocalFileRevisionSchema.optional(),
    maxBytes: z.number().int().min(1).max(homeFilesMaxBytes).optional(),
    pathSegmentsBase64: z.array(LocalPathSegmentBase64Schema).min(1).max(256),
    root: HomeFileRootKindSchema.optional(),
    transfer: RunFileTransferSchema,
    purpose: z.enum(["app-html", "ui-build"]).optional(),
    /** Only this part of the file; `metadata` still tells its whole size. */
    range: FileRangeSchema.optional(),
    type: z.literal("host.home-files.download"),
  }),
  z.strictObject({
    ...base,
    directory: z.string().min(1).max(4_096),
    maxBytes: z.number().int().min(1).max(homeFilesExportMaxBytes),
    transfer: RunFileTransferSchema,
    type: z.literal("host.home-files.write"),
  }),
  /** Takes one piece of a file into a task's folder; without `transfer` it only asks. */
  z.strictObject({
    ...base,
    ...filePieceShape,
    /** Agent home without one. */
    root: TaskFileRootSchema.optional(),
    transfer: RunFileTransferSchema.optional(),
    type: z.literal("host.home-files.put"),
  }),
  /**
   * Agent home's AGENTS.md, read by the Agent home computer's Runner with the same read a Run there
   * makes, for a Run away from the Home.
   */
  z.strictObject({
    ...base,
    type: z.literal("host.home-files.instructions"),
  }),
  /**
   * The next part of one copy of the whole Agent home, as a single tree in the deployment
   * archive's tar format, read on the Agent home computer for a move or a backup. Parts are asked
   * for in order from 0; the copy ends at the part answered `eof`.
   */
  z.strictObject({
    ...base,
    exportId: z.uuid(),
    part: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    transfer: RunFileTransferSchema,
    type: z.literal("host.home-files.pack"),
  }),
  /**
   * What follows `position` in a move's copy of Agent home, made on the computer that has it while
   * everybody works there. With `send`, `length` of that very part's bytes go to the Host too, from
   * `start` on: a larger part goes in several requests.
   */
  z.strictObject({
    ...base,
    archiveId: z.string().regex(/^arc_[0-9a-f-]{36}$/u),
    deploymentId: DeploymentIdSchema,
    /** Seals this copy alone, never the move's archive. */
    dataKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/u),
    position: AgentHomeCopyPositionSchema,
    /** The seal under which nothing changes in Agent home any more; null while it is in use. */
    seal: z.string().min(1).max(64).nullable(),
    send: z
      .strictObject({
        digest: z.string().regex(/^[0-9a-f]{64}$/u),
        start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        length: z.number().int().min(1).max(homeFilesMaxBytes),
        transfer: RunFileTransferSchema,
      })
      .optional(),
    type: z.literal("host.home-files.copy"),
  }),
  z.strictObject({
    ...base,
    type: z.literal("host.home-files.cancel"),
  }),
]);
export type HostHomeFileRequest = z.infer<typeof HostHomeFileRequestSchema>;

export const RunnerHomeFileDataSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply-inventory"), keys: ReplyInventorySchema }),
  z.strictObject({ kind: z.literal("reply"), result: ReplyFolderResultSchema }),
  z.strictObject({
    kind: z.literal("interface"),
    merged: z
      .string()
      .regex(/^[0-9a-f]{40}$/u)
      .optional(),
    /** The build's folder under `interface-update`, there until the next one. */
    path: z
      .string()
      .regex(/^[A-Za-z0-9]+\/build$/u)
      .optional(),
    reason: z.string().max(240).optional(),
  }),
  z.strictObject({
    kind: z.literal("list"),
    listing: LocalDirectoryListingSchema,
    rootScope: LocalFileRevisionSchema,
  }),
  z.strictObject({
    bytesRead: z.number().int().nonnegative().max(localFilesMaximumReadBytes),
    contentBase64: z.string().max(700_000),
    eof: z.boolean(),
    kind: z.literal("read"),
    metadata: LocalFileMetadataSchema,
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    rootScope: LocalFileRevisionSchema,
  }),
  z.strictObject({
    key: z
      .string()
      .min(1)
      .max(16_384)
      .regex(/^[\w-]+$/u),
    kind: z.literal("resolve"),
    metadata: LocalFileMetadataSchema,
    name: z.string().min(1).max(1_024),
    rootScope: LocalFileRevisionSchema,
  }),
  z.strictObject({ ...FileSearchResultSchema.shape, kind: z.literal("search") }),
  z.strictObject({ ...FilePieceReceiptSchema.shape, kind: z.literal("put") }),
  z.strictObject({
    kind: z.literal("download"),
    length: z.number().int().nonnegative().max(uiBuildMaximumBytes),
    metadata: LocalFileMetadataSchema,
    rootScope: LocalFileRevisionSchema,
  }),
  z.strictObject({
    filesWritten: z.number().int().nonnegative().max(homeFilesExportMaxFiles),
    kind: z.literal("write"),
    rootScope: LocalFileRevisionSchema,
  }),
  z.strictObject({
    kind: z.literal("instructions"),
    /** Null when Agent home has no AGENTS.md. */
    text: AgentInstructionsTextSchema.nullable(),
  }),
  z.strictObject({
    bytes: z.number().int().positive().max(agentHomePackPartBytes),
    eof: z.boolean(),
    kind: z.literal("pack"),
    part: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** At `eof`: the SHA-256 of every part's bytes in order. */
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("copy"),
    next: z.union([
      // `lost`: this computer knows nothing of that position, so the target has to start over.
      z.enum(["making", "unchanged", "complete", "lost"]),
      z.strictObject({
        digest: z.string().regex(/^[0-9a-f]{64}$/u),
        final: z.boolean(),
        sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      }),
    ]),
    progress: z.strictObject({
      caughtUp: z.boolean(),
      completed: z.string().max(64).nullable(),
      looks: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      sentBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      totalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    }),
  }),
  z.strictObject({
    kind: z.literal("cancel"),
  }),
]);
export type RunnerHomeFileData = z.infer<typeof RunnerHomeFileDataSchema>;

export const RunnerHomeFileResultSchema = z
  .strictObject({
    ...base,
    data: RunnerHomeFileDataSchema.optional(),
    errorCode: HomeFileErrorCodeSchema.optional(),
    message: z.string().min(1).max(500).optional(),
    ok: z.boolean(),
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    type: z.literal("runner.home-files.result"),
  })
  .superRefine((value, context) => {
    if (value.ok && !value.data) {
      context.addIssue({
        code: "custom",
        message: "Successful home-files result must include data",
        path: ["data"],
      });
    }
    if (!value.ok && !value.errorCode) {
      context.addIssue({
        code: "custom",
        message: "Failed home-files result must include errorCode",
        path: ["errorCode"],
      });
    }
  });
export type RunnerHomeFileResult = z.infer<typeof RunnerHomeFileResultSchema>;

export const RunnerOutputImagePublishSchema = z.strictObject({
  ...base,
  extension: HomeFileOutputImageExtensionSchema,
  mediaType: ToolOutputImageMediaTypeSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sizeBytes: z.number().int().positive().max(homeFilesOutputImageMaxBytes),
  type: z.literal("runner.output-image.publish"),
});
export type RunnerOutputImagePublish = z.infer<typeof RunnerOutputImagePublishSchema>;

export const HostOutputImageUploadSchema = z
  .strictObject({
    ...base,
    message: z.string().min(1).max(500).optional(),
    status: z.enum(["exists", "upload", "rejected"]),
    transfer: RunFileTransferSchema.optional(),
    type: z.literal("host.output-image.upload"),
  })
  .superRefine((value, context) => {
    if (value.status === "upload" && !value.transfer) {
      context.addIssue({
        code: "custom",
        message: "Upload output-image response must include transfer",
        path: ["transfer"],
      });
    }
  });
export type HostOutputImageUpload = z.infer<typeof HostOutputImageUploadSchema>;

export const HomeFileExportManifestSchema = z.strictObject({
  directory: z.string().min(1).max(4_096),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4_096),
        sizeBytes: z.number().int().nonnegative().max(homeFilesExportMaxBytes),
      }),
    )
    .max(homeFilesExportMaxFiles),
});
export type HomeFileExportManifest = z.infer<typeof HomeFileExportManifestSchema>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeHomeFileExportBundle(input: {
  readonly directory: string;
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  readonly maxBytes?: number;
}): Uint8Array {
  const maxBytes = input.maxBytes ?? homeFilesExportMaxBytes;
  const manifest = HomeFileExportManifestSchema.parse({
    directory: input.directory,
    files: input.files.map((file) => ({ path: file.path, sizeBytes: file.bytes.byteLength })),
  });
  let totalPayloadBytes = 0;
  for (const file of input.files) {
    totalPayloadBytes += file.bytes.byteLength;
    if (totalPayloadBytes > maxBytes) {
      throw new Error(`Export bundle exceeds the ${maxBytes} byte limit`);
    }
  }
  const manifestBytes = encoder.encode(JSON.stringify(manifest));
  if (manifestBytes.byteLength > homeFilesExportManifestMaxBytes) {
    throw new Error("Export bundle manifest exceeds its byte limit");
  }
  const bundle = new Uint8Array(4 + manifestBytes.byteLength + totalPayloadBytes);
  new DataView(bundle.buffer, bundle.byteOffset, bundle.byteLength).setUint32(
    0,
    manifestBytes.byteLength,
    false,
  );
  bundle.set(manifestBytes, 4);
  let offset = 4 + manifestBytes.byteLength;
  for (const file of input.files) {
    bundle.set(file.bytes, offset);
    offset += file.bytes.byteLength;
  }
  return bundle;
}

export function decodeHomeFileExportBundle(
  bundle: Uint8Array,
  maxBytes = homeFilesExportMaxBytes,
): {
  readonly directory: string;
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
} {
  if (bundle.byteLength < 4) {
    throw new Error("Export bundle is truncated");
  }
  const manifestLength = new DataView(
    bundle.buffer,
    bundle.byteOffset,
    bundle.byteLength,
  ).getUint32(0, false);
  if (
    manifestLength < 2 ||
    manifestLength > homeFilesExportManifestMaxBytes ||
    4 + manifestLength > bundle.byteLength
  ) {
    throw new Error("Export bundle manifest length is invalid");
  }
  const manifestText = decoder.decode(bundle.subarray(4, 4 + manifestLength));
  const manifest = HomeFileExportManifestSchema.parse(JSON.parse(manifestText));
  let offset = 4 + manifestLength;
  let totalPayloadBytes = 0;
  const files: { readonly path: string; readonly bytes: Uint8Array }[] = [];
  for (const entry of manifest.files) {
    totalPayloadBytes += entry.sizeBytes;
    if (totalPayloadBytes > maxBytes) {
      throw new Error(`Export bundle exceeds the ${maxBytes} byte limit`);
    }
    if (offset + entry.sizeBytes > bundle.byteLength) {
      throw new Error("Export bundle payload is truncated");
    }
    files.push({
      path: entry.path,
      bytes: bundle.subarray(offset, offset + entry.sizeBytes),
    });
    offset += entry.sizeBytes;
  }
  if (offset !== bundle.byteLength) {
    throw new Error("Export bundle has unexpected trailing bytes");
  }
  return { directory: manifest.directory, files };
}
