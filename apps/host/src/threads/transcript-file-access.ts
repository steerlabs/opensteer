import { executionEnvironmentAdmitted } from "@opensteer/database";
import { sql } from "kysely";
import { embeddedMediaType } from "@opensteer/shared/transcriptMedia";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OpensteerError,
  attachmentMaxBytes,
  type ExecutionNodeId,
  type RunnerId,
  type RunId,
  type ThreadId,
  type ToolOutputImage,
  type UserId,
} from "@opensteer/core";
import {
  type FileResource,
  type FilePieceReceipt,
  type FilePutInput,
  type FileRange,
  type FileSearchInput,
  type FileSearchResult,
  type HomeFileRootKind,
  type FileSource,
  transcriptFileContentMaxBytes,
} from "@opensteer/protocol";
import type { DatabaseSchema } from "@opensteer/database";
import { isNetworkPath } from "@opensteer/shared/fileHref";
import { homeRelativePath } from "@opensteer/shared/homeRelativePath";
import type { Kysely } from "kysely";
import type { AttachmentService } from "../attachments/attachment-service.js";
import type { AgentHomeFiles } from "./agent-home-files.js";
import type { HostOutputImageStore } from "./host-output-images.js";
import {
  ComputerWoke,
  fileTooLarge,
  fileUnavailable,
  rootedFileKey,
  rootedFileSegments,
} from "./rooted-file-reader.js";

export type FileActor = { userId: UserId; sessionId: string };
export type FileContext = { userId: UserId; threadId: ThreadId | null };
export type ResolvedTranscriptFile = {
  resource: FileResource;
  name: string;
  sizeBytes: number;
  mediaType: string;
};
type TaskPlacement = {
  computerId: RunnerId;
  root?: Extract<HomeFileRootKind, { kind: "task" }>;
  movedFrom?: string;
  fromConnection?: boolean;
};

type LinkTargets = {
  readonly primary?: {
    readonly computerId: RunnerId;
    readonly root?: Extract<HomeFileRootKind, { kind: "task" }>;
  };
  readonly movedFrom?: string;
  readonly home: "always" | "absolute-only" | "never";
  readonly homeOnOffline: boolean;
};

/** Single placement rule for resolving and reading transcript file links. */
function linkTargets(task: TaskPlacement | null | undefined, withRun: boolean): LinkTargets | null {
  if (task === null || (withRun && !task)) return null;
  if (!task) return { home: "always", homeOnOffline: false };
  // Links without a Run in a task from a connection resolve against Agent home
  // (on another computer, only absolute paths do), rather than the task folder.
  if (!withRun && task.fromConnection) {
    return {
      home: task.root?.workspace === "away" ? "absolute-only" : "always",
      homeOnOffline: false,
    };
  }
  if (!withRun && !task.root) return { home: "always", homeOnOffline: false };
  const moved = Boolean(task.movedFrom);
  const homeFolder = task.root?.workspace === "home" && Boolean(task.root.folder);
  return {
    primary: { computerId: task.computerId, ...(task.root ? { root: task.root } : {}) },
    ...(task.movedFrom ? { movedFrom: task.movedFrom } : {}),
    home: moved || homeFolder ? "always" : "never",
    homeOnOffline: moved && !withRun,
  };
}

/** Derive both machine and folder from stored execution state, never from a client-supplied path. */
export async function transcriptTaskRoot(
  database: Kysely<DatabaseSchema>,
  context: FileContext,
  runId: RunId,
): Promise<TaskPlacement | null> {
  if (!context.threadId) return null;
  const row = await database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "runs.environmentId")
    .innerJoin("runAttempts", "runAttempts.runId", "runs.id")
    .innerJoin("personalSettings", "personalSettings.ownerId", "runs.requestedBy")
    .where("personalSettings.agentHomeRebind", "=", false)
    .where("runs.id", "=", runId)
    .where("runs.threadId", "=", context.threadId)
    .where("runs.requestedBy", "=", context.userId)
    .where("runAttempts.status", "=", "current")
    .whereRef("runAttempts.runnerId", "=", "executionEnvironments.runnerId")
    .where("runs.connectionId", "is", null)
    .where(executionEnvironmentAdmitted(sql.ref("runs.environmentId"), context.userId))
    .select([
      "threads.folder",
      "runAttempts.runnerId",
      "runAttempts.agentHomePath as dispatchHome",
      "personalSettings.agentHomeComputerId",
      "personalSettings.agentHomePath",
    ])
    .executeTakeFirst();
  if (!row?.runnerId) return null;

  // Agent home travels with Home. An away workspace and a project outside
  // Agent home stay on their original computer, even if the two swap roles.
  const movedFrom =
    row.dispatchHome &&
    (row.runnerId !== row.agentHomeComputerId || row.dispatchHome !== row.agentHomePath)
      ? row.dispatchHome
      : undefined;
  let folder = row.folder;
  let useHome = row.dispatchHome !== null;
  if (movedFrom && folder && isAbsoluteAnyPlatform(folder)) {
    const relative = homeRelativePath(movedFrom, folder);
    if (relative === null) useHome = false;
    else folder = relative;
  }
  const placement: TaskPlacement = { computerId: useHome ? row.agentHomeComputerId : row.runnerId };
  if (movedFrom) placement.movedFrom = movedFrom;
  if (!useHome || folder)
    placement.root = {
      kind: "task",
      workspace: useHome ? "home" : "away",
      ...(folder ? { folder } : {}),
    };
  return placement;
}

/** The folder a task works in, or one not started yet would, from what the Home stores. */
export async function taskFolderRoot(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  place: FileSearchInput["place"],
): Promise<TaskPlacement | null> {
  const work =
    "environmentId" in place
      ? {
          environmentId: place.environmentId,
          folder: place.folder ?? null,
          originConnectionId: null,
        }
      : await database
          .selectFrom("threads")
          .select(["environmentId", "folder", "originConnectionId"])
          .where("id", "=", place.threadId)
          .where("createdBy", "=", userId)
          .where("removedAt", "is", null)
          .executeTakeFirst();
  if (!work) return null;
  const computer = await database
    .selectFrom("executionEnvironments")
    .innerJoin("personalSettings", (join) => join.on("personalSettings.ownerId", "=", userId))
    .select([
      "executionEnvironments.runnerId",
      "personalSettings.agentHomeComputerId",
      "personalSettings.agentHomePath",
    ])
    .where("personalSettings.agentHomeRebind", "=", false)
    .where("executionEnvironments.id", "=", work.environmentId)
    .where(executionEnvironmentAdmitted(sql.ref("executionEnvironments.id"), userId))
    .executeTakeFirst();
  if (!computer?.runnerId) return null;
  const home = computer.runnerId === computer.agentHomeComputerId;
  const moved =
    "threadId" in place && !home && work.originConnectionId === null
      ? await database
          .selectFrom("runs")
          .innerJoin("runAttempts", "runAttempts.runId", "runs.id")
          .select("runAttempts.agentHomePath")
          .where("runs.threadId", "=", place.threadId)
          .where("runs.requestedBy", "=", userId)
          .where("runs.connectionId", "is", null)
          .where("runAttempts.status", "=", "current")
          .where("runAttempts.agentHomePath", "is not", null)
          .where((eb) =>
            eb.or([
              eb("runAttempts.runnerId", "!=", computer.agentHomeComputerId),
              eb("runAttempts.agentHomePath", "!=", computer.agentHomePath),
            ]),
          )
          .orderBy("runs.createdAt", "desc")
          .executeTakeFirst()
      : undefined;
  const root = {
    kind: "task" as const,
    workspace: home ? ("home" as const) : ("away" as const),
    ...(work.folder ? { folder: work.folder } : {}),
  };
  return {
    computerId: computer.runnerId,
    ...(home && !work.folder ? {} : { root }),
    ...(work.originConnectionId !== null ? { fromConnection: true } : {}),
    ...(moved?.agentHomePath ? { movedFrom: moved.agentHomePath } : {}),
  };
}
type OutputImage = Pick<ToolOutputImage, "path" | "mediaType"> & {
  id: string;
  runnerId?: RunnerId | null;
};

const outputImageFilenamePattern = /^[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp|avif|svg)$/u;
const types: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/plain",
  ".json": "application/json",
  ".html": "text/html",
  ".xml": "application/xml",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
};
export const transcriptMediaType = (name: string) =>
  embeddedMediaType(name) ?? types[path.extname(name).toLowerCase()] ?? "application/octet-stream";

function privateReadError(error: unknown, signal?: AbortSignal): never {
  signal?.throwIfAborted();
  if (error instanceof ComputerWoke) throw error;
  if (
    error instanceof OpensteerError &&
    (error.code === "resource_exhausted" || error.reason === "unsupported-runner")
  )
    throw error;
  throw fileUnavailable();
}

function remoteBasename(filePath: string): string {
  const parts = filePath.split(/[/\\]/u);
  return parts.at(-1) ?? "";
}

function isAbsoluteAnyPlatform(filePath: string): boolean {
  return filePath.startsWith("/") || /^[A-Za-z]:[/\\]/u.test(filePath);
}

/** Sole admission policy for personal transcript files and media. Locators confer no authority. */
export class TranscriptFileAccess {
  readonly options: {
    home: AgentHomeFiles;
    taskRoot?: (context: FileContext, runId: RunId) => Promise<TaskPlacement | null>;
    taskFolder?: (userId: UserId, place: FileSearchInput["place"]) => Promise<TaskPlacement | null>;
    attachments: AttachmentService;
    outputImageStore: HostOutputImageStore;
    admit: (context: FileContext) => Promise<boolean>;
    outputImages: (input: {
      ownerId: UserId;
      threadId: ThreadId;
      paths: readonly string[];
    }) => Promise<readonly OutputImage[]>;
    outputImage: (input: {
      ownerId: UserId;
      threadId: ThreadId;
      imageId: string;
      nodeId?: ExecutionNodeId;
    }) => Promise<OutputImage | null>;
  };
  constructor(options: TranscriptFileAccess["options"]) {
    this.options = options;
  }

  async admit(context: FileContext) {
    try {
      if (!(await this.options.admit(context))) throw fileUnavailable();
    } catch (e) {
      if (e instanceof OpensteerError && ["forbidden", "not_found"].includes(e.code))
        throw fileUnavailable();
      throw e;
    }
  }

  /** Validates syntax and decodes legacy `file://` URLs without expanding `~/` on the Host. */
  async normalizeImageSource(source: FileSource): Promise<FileSource> {
    if (source.kind !== "path") return source;
    let value = source.path;
    if (/^file:/iu.test(value)) {
      if (
        value
          .replace(/%2e/giu, ".")
          .split(/[/\\]/u)
          .some((p) => p === "." || p === "..")
      )
        throw fileUnavailable();
      const url = new URL(value);
      if (
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash ||
        (url.hostname && url.hostname !== "localhost")
      )
        throw fileUnavailable();
      // fileURLToPath is the only decoding boundary, for legacy image URLs only.
      value = fileURLToPath(url, { windows: /^\/[A-Za-z]:\//u.test(url.pathname) });
    } else if (/^[a-z][a-z\d+.-]*:/iu.test(value) && !/^[a-z]:[/\\]/iu.test(value))
      throw fileUnavailable();
    if (
      /\p{Cc}/u.test(value) ||
      isNetworkPath(value) ||
      value.split(/[/\\]/u).some((p) => p === "..")
    )
      throw fileUnavailable();
    // Preserve `~/` and relative paths so the hosting Runner expands them against its own home.
    return { ...source, path: value };
  }

  async resolveMany(
    sources: readonly FileSource[],
    context: FileContext,
    signal?: AbortSignal,
    onDeviceFailure?: (index: number, reason: "offline" | "update") => void,
  ) {
    await this.admit(context);
    signal?.throwIfAborted();
    const candidateImagePaths = sources.flatMap((s) => {
      if (s.kind !== "path" || !isAbsoluteAnyPlatform(s.path)) return [];
      const name = remoteBasename(s.path);
      return outputImageFilenamePattern.test(name) ? [s.path] : [];
    });
    // Asked once per call when a link in a task names no Run, so every link starts in its folder.
    const folder =
      context.threadId &&
      this.options.taskFolder &&
      sources.some((s) => s.kind === "path" && !s.runId)
        ? this.options.taskFolder(context.userId, { threadId: context.threadId })
        : undefined;
    folder?.catch(() => undefined);
    const images =
      context.threadId && candidateImagePaths.length
        ? await this.options.outputImages({
            ownerId: context.userId,
            threadId: context.threadId,
            paths: [...new Set(candidateImagePaths)],
          })
        : [];
    return Promise.all(
      sources.map(async (source, index) => {
        try {
          return await this.#resolve(source, context, images, folder, signal);
        } catch (error) {
          if (!onDeviceFailure || !(error instanceof OpensteerError)) throw error;
          if (error.code === "runner_offline") onDeviceFailure(index, "offline");
          else if (error.reason === "unsupported-runner") onDeviceFailure(index, "update");
          else throw error;
          return null;
        }
      }),
    );
  }

  async resolve(source: FileSource, context: FileContext, signal?: AbortSignal) {
    return (await this.resolveMany([source], context, signal))[0] ?? null;
  }

  async #resolve(
    source: FileSource,
    context: FileContext,
    images: readonly OutputImage[],
    folder: Promise<TaskPlacement | null> | undefined,
    signal?: AbortSignal,
  ): Promise<ResolvedTranscriptFile | null> {
    let reportOffline = false;
    try {
      signal?.throwIfAborted();
      if (source.kind === "attachment") {
        const a = await this.options.attachments.get(source.attachmentId, context.userId);
        if (
          a.state !== "ready" ||
          !a.sha256 ||
          (!a.messageId && new Date(a.expiresAt).getTime() <= Date.now())
        )
          return null;
        return {
          resource: { kind: "attachment", attachmentId: a.id, revision: a.sha256 },
          name: a.name,
          sizeBytes: a.sizeBytes,
          mediaType: a.mediaType,
        };
      }
      if (source.kind === "transcript-image") {
        if (!context.threadId) return null;
        const image = await this.options.outputImage({
          ownerId: context.userId,
          threadId: context.threadId,
          imageId: source.imageId,
          ...(source.nodeId ? { nodeId: source.nodeId } : {}),
        });
        return image ? await this.#resolveImage(image, source.nodeId, signal) : null;
      }
      if (context.threadId) {
        const image = images.find((i) => i.path === source.path);
        if (image) return await this.#resolveImage(image, undefined, signal);
      }
      const options = { allowRelative: true, allowTilde: true };
      const task = source.runId
        ? await this.options.taskRoot?.(context, source.runId)
        : folder
          ? await folder
          : undefined;
      const targets = linkTargets(task, Boolean(source.runId));
      if (!targets) return null;
      if (targets.primary) {
        reportOffline = true;
        const { movedFrom, primary } = targets;
        if (movedFrom && isAbsoluteAnyPlatform(source.path)) {
          const relative = homeRelativePath(movedFrom, source.path);
          if (relative !== null) return await this.#homeFile(relative, signal);
          if (primary.root?.workspace !== "away") return null;
        }
        try {
          const f = await this.options.home.resolvePath(
            source.path,
            { ...primary, ...options },
            signal,
          );
          return {
            resource: source.runId
              ? { kind: "task" as const, runId: source.runId, key: f.key, revision: f.revision }
              : { kind: "home" as const, key: f.key, revision: f.revision },
            name: f.name,
            sizeBytes: f.sizeBytes,
            mediaType: transcriptMediaType(f.name),
          };
        } catch (error) {
          // Home tasks can also link Agent home. Prefer the working folder when both
          // contain the same relative name. A moved absolute path was already handled above.
          // While a moved Home's old computer is offline, a link without a Run may be in the new one.
          if (
            targets.home !== "always" ||
            (source.runId && movedFrom && isAbsoluteAnyPlatform(source.path)) ||
            !primary.root ||
            !(error instanceof OpensteerError) ||
            (error.code !== "not_found" &&
              !(targets.homeOnOffline && error.code === "runner_offline"))
          )
            throw error;
          try {
            return await this.#homeFile(source.path, signal);
          } catch (homeError) {
            if (homeError instanceof ComputerWoke) throw homeError;
            throw error.code === "runner_offline" ? error : homeError;
          }
        }
      } else if (
        targets.home === "never" ||
        (targets.home === "absolute-only" && !isAbsoluteAnyPlatform(source.path))
      )
        return null;
      return await this.#homeFile(source.path, signal);
    } catch (e) {
      signal?.throwIfAborted();
      if (reportOffline && e instanceof OpensteerError && e.code === "runner_offline") throw e;
      if (e instanceof OpensteerError && e.reason !== "unsupported-runner") return null;
      throw e;
    }
  }

  async #homeFile(file: string, signal?: AbortSignal): Promise<ResolvedTranscriptFile> {
    const f = await this.options.home.resolvePath(
      file,
      { allowRelative: true, allowTilde: true },
      signal,
    );
    return {
      resource: { kind: "home", key: f.key, revision: f.revision },
      name: f.name,
      sizeBytes: f.sizeBytes,
      mediaType: transcriptMediaType(f.name),
    };
  }

  async #resolveImage(
    image: OutputImage,
    nodeId: ExecutionNodeId | undefined,
    signal?: AbortSignal,
  ): Promise<ResolvedTranscriptFile> {
    const name = remoteBasename(image.path);
    const revision = this.options.outputImageStore.revision(name);
    if (revision) {
      const hostStored = await this.options.outputImageStore.stat(name, signal);
      if (hostStored) {
        return {
          name: hostStored.name,
          sizeBytes: hostStored.sizeBytes,
          resource: {
            kind: "output-image" as const,
            imageId: image.id,
            ...(nodeId ? { nodeId } : {}),
            revision: hostStored.revision,
          },
          mediaType: image.mediaType,
        };
      }

      const key = rootedFileKey([Buffer.from(name).toString("base64url")]);
      const probe = await this.options.home.read(
        key,
        {
          maxBytes: 1,
          root: "output-images",
          ...(image.runnerId ? { computerId: image.runnerId } : {}),
        },
        signal,
      );
      return {
        name,
        sizeBytes: probe.metadata.sizeBytes,
        resource: {
          kind: "output-image" as const,
          imageId: image.id,
          ...(nodeId ? { nodeId } : {}),
          revision,
        },
        mediaType: image.mediaType,
      };
    }
    const f = await this.options.home.resolveAbsolutePath(image.path, signal);
    return {
      name: f.name,
      sizeBytes: f.sizeBytes,
      resource: {
        kind: "output-image" as const,
        imageId: image.id,
        ...(nodeId ? { nodeId } : {}),
        revision: f.revision,
      },
      mediaType: image.mediaType,
    };
  }

  /** Null when the folder is not this person's to search. */
  async search(
    { place, query }: FileSearchInput,
    userId: UserId,
    signal: AbortSignal,
  ): Promise<FileSearchResult | null> {
    await this.admit({ userId, threadId: "threadId" in place ? place.threadId : null });
    const folder = await this.options.taskFolder?.(userId, place);
    return folder ? await this.options.home.search(folder, query, signal) : null;
  }

  /** Null when the folder is not this person's to add to. */
  async put(
    { place, ...piece }: FilePutInput,
    bytes: Uint8Array,
    userId: UserId,
    signal: AbortSignal,
  ): Promise<FilePieceReceipt | null> {
    await this.admit({ userId, threadId: "threadId" in place ? place.threadId : null });
    const folder = await this.options.taskFolder?.(userId, place);
    return folder ? await this.options.home.put(folder, piece, bytes, signal) : null;
  }

  async read(
    resource: FileResource,
    context: FileContext,
    options: { maxBytes: number; full?: boolean; offset?: number; range?: FileRange },
    signal?: AbortSignal,
  ) {
    await this.admit(context);
    signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(options.maxBytes) ||
      options.maxBytes < 1 ||
      options.maxBytes > transcriptFileContentMaxBytes
    )
      throw fileUnavailable();
    if (resource.kind === "attachment") {
      try {
        const a = await this.options.attachments.get(resource.attachmentId, context.userId);
        if (a.state !== "ready" || a.sha256 !== resource.revision) throw fileUnavailable();
        const cap = Math.min(options.maxBytes, attachmentMaxBytes);
        if (options.full && a.sizeBytes > cap) throw fileTooLarge(a.sizeBytes, cap);
        const result = options.full
          ? await this.options.attachments.contentForUser(a.id, context.userId, signal)
          : await this.options.attachments.previewForUser(a.id, context.userId, cap, signal);
        if (result.metadata.etag !== `"sha256-${resource.revision}"`) throw fileUnavailable();
        return {
          ...result,
          bytes: Buffer.isBuffer(result.bytes) ? result.bytes : Buffer.from(result.bytes),
          name: a.name,
          mediaType: a.mediaType,
        };
      } catch (e) {
        privateReadError(e, signal);
      }
    }
    if (resource.kind === "home" || resource.kind === "task") {
      const task =
        resource.kind === "task"
          ? await this.options.taskRoot?.(context, resource.runId)
          : context.threadId && this.options.taskFolder
            ? await this.options.taskFolder(context.userId, { threadId: context.threadId })
            : undefined;
      const targets = linkTargets(task, resource.kind === "task");
      if (!targets) throw fileUnavailable();
      const key = resource.key;
      let name: string;
      try {
        name = Buffer.from(rootedFileSegments(key).at(-1)!, "base64url").toString();
      } catch {
        throw fileUnavailable();
      }
      const mediaType = transcriptMediaType(name);
      const readFrom = async (placement: {
        readonly computerId?: RunnerId;
        readonly root?: Extract<HomeFileRootKind, { kind: "task" }>;
      }) => {
        const result = options.full
          ? await this.options.home.readContent(
              key,
              {
                ...placement,
                expectedRevision: resource.revision,
                maxBytes: options.maxBytes,
                ...(options.range ? { range: options.range } : {}),
              },
              signal,
            )
          : await this.options.home.read(
              key,
              {
                ...placement,
                offset: options.offset ?? 0,
                expectedRevision: resource.revision,
                maxBytes: Math.min(options.maxBytes, 512 * 1024),
              },
              signal,
            );
        return {
          bytes: result.bytes,
          name,
          mediaType,
          metadata: {
            contentType: mediaType,
            etag: `"${resource.revision}"`,
            modifiedAt: result.metadata.modifiedAt,
            sizeBytes: result.metadata.sizeBytes,
            truncated: !result.eof,
          },
        };
      };
      try {
        if (resource.kind === "task") return await readFrom(targets.primary!);
        if (targets.primary) {
          try {
            return await readFrom(targets.primary);
          } catch (error) {
            if (error instanceof ComputerWoke) throw error;
            // A `home` resource in a task with a Home folder or a moved Home may belong
            // to Agent home; expectedRootScope ensures only its own root matches.
            if (
              targets.home !== "always" ||
              !(error instanceof OpensteerError) ||
              (error.code !== "not_found" &&
                !(targets.homeOnOffline && error.code === "runner_offline"))
            )
              throw error;
            try {
              return await readFrom({});
            } catch (homeError) {
              if (homeError instanceof ComputerWoke) throw homeError;
              throw error.code === "runner_offline" ? error : homeError;
            }
          }
        }
        return await readFrom({});
      } catch (e) {
        if (Boolean(targets.primary) && e instanceof OpensteerError && e.code === "runner_offline")
          throw e;
        privateReadError(e, signal);
      }
    }
    if (!context.threadId) throw fileUnavailable();
    const image = await this.options.outputImage({
      ownerId: context.userId,
      threadId: context.threadId,
      imageId: resource.imageId,
      ...(resource.nodeId ? { nodeId: resource.nodeId } : {}),
    });
    if (!image) throw fileUnavailable();
    const name = remoteBasename(image.path);
    const mediaType = image.mediaType;
    try {
      const publishedRevision = this.options.outputImageStore.revision(name);
      const isManagedImage = publishedRevision !== undefined;
      const usesDigest = isManagedImage && resource.revision === publishedRevision;
      if (usesDigest && (await this.options.outputImageStore.stat(name, signal))) {
        const result = await this.options.outputImageStore.read(
          name,
          {
            expectedRevision: resource.revision,
            ...(options.full ? { full: true } : {}),
            maxBytes: options.full ? options.maxBytes : Math.min(options.maxBytes, 512 * 1024),
          },
          signal,
        );
        return {
          bytes: result.bytes,
          name,
          mediaType,
          metadata: {
            contentType: mediaType,
            etag: `"${resource.revision}"`,
            modifiedAt: result.metadata.modifiedAt,
            sizeBytes: result.metadata.sizeBytes,
            truncated: !result.eof,
          },
        };
      }
      const key = isManagedImage
        ? rootedFileKey([Buffer.from(name).toString("base64url")])
        : (await this.options.home.resolveAbsolutePath(image.path, signal)).key;
      const root = isManagedImage ? ("output-images" as const) : ("agent-home" as const);
      const placement = {
        root,
        ...(isManagedImage && image.runnerId ? { computerId: image.runnerId } : {}),
      };
      const expectedRevision = usesDigest
        ? (await this.options.home.read(key, { ...placement, maxBytes: 1 }, signal)).metadata
            .revision
        : resource.revision;
      const result = options.full
        ? await this.options.home.readContent(
            key,
            { ...placement, expectedRevision, maxBytes: options.maxBytes },
            signal,
          )
        : await this.options.home.read(
            key,
            {
              ...placement,
              expectedRevision,
              maxBytes: Math.min(options.maxBytes, 512 * 1024),
            },
            signal,
          );
      if (
        isManagedImage &&
        options.full &&
        createHash("sha256").update(result.bytes).digest("hex") !== name.split(".")[0]
      )
        throw fileUnavailable();
      return {
        bytes: result.bytes,
        name,
        mediaType,
        metadata: {
          contentType: mediaType,
          etag: `"${resource.revision}"`,
          modifiedAt: result.metadata.modifiedAt,
          sizeBytes: result.metadata.sizeBytes,
          truncated: !result.eof,
        },
      };
    } catch (e) {
      privateReadError(e, signal);
    }
  }

  close() {}
}
