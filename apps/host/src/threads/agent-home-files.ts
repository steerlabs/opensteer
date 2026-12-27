import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { Readable } from "node:stream";
import {
  OpensteerError,
  appMaxBytes,
  type ComputerFolder,
  type RunnerId,
  type RunId,
} from "@opensteer/core";
import {
  FolderDirectoryPageSchema,
  FolderFileKeySchema,
  encodeHomeFileExportBundle,
  folderFilePreviewMaxBytes,
  homeFilesExportMaxBytes,
  homeFilesMaxBytes,
  uiBuildMaximumBytes,
  type FilePieceReceipt,
  type FilePutInput,
  type FileSearchResult,
  type FolderDirectoryPage,
  type HomeFileRootKind,
  type RunnerHomeFileResult,
  type ReplyFolderResult,
} from "@opensteer/protocol";
import { localFilesMaximumDirectoryOffset } from "@opensteer/shared/files/models";
import { z } from "zod";
import {
  RootedFileReader,
  fileTooLarge,
  parseScopedRevision,
  rootedFileKey,
  rootedFileSegments,
  type HomeFilesTransport,
} from "./rooted-file-reader.js";

type TaskFileRoot = Extract<HomeFileRootKind, { kind: "task" }>;
/** Agent home without one: what the hosting Runner built last to update the person's interface. */
type BundleRoot = Extract<HomeFileRootKind, "interface-update">;

const cursorSchema = z.strictObject({
  revision: z.string().length(43),
  offset: z.number().int().min(0).max(localFilesMaximumDirectoryOffset),
  scope: z.string().length(43),
  parentKey: FolderFileKeySchema,
});
const badKey = () =>
  new OpensteerError({ code: "bad_request", message: "Invalid folder file key" });
export function folderFileSegments(key: string): string[] {
  const encoded = FolderFileKeySchema.parse(key);
  try {
    return encoded === "" ? [] : rootedFileSegments(encoded);
  } catch {
    throw badKey();
  }
}

function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new OpensteerError({ code: "folder_unavailable", message: "Agent home file request failed" });
}

function mapHomeFileError(result: RunnerHomeFileResult, maxBytes?: number): OpensteerError {
  const message = result.message ?? "Agent home file operation failed";
  switch (result.errorCode) {
    case "not_found":
      return new OpensteerError({ code: "not_found", message });
    case "bad_request":
      return new OpensteerError({ code: "bad_request", message });
    case "file_too_large":
      return maxBytes !== undefined
        ? fileTooLarge(result.sizeBytes ?? maxBytes + 1, maxBytes)
        : new OpensteerError({
            code: "resource_exhausted",
            reason: "file-too-large",
            message,
          });
    case "revision_mismatch":
      return new OpensteerError({ code: "conflict", reason: "revision-mismatch", message });
    case "conflict":
      return new OpensteerError({ code: "conflict", message });
    case "disk_full":
      return new OpensteerError({ code: "conflict", reason: "disk-full", message });
    default:
      return new OpensteerError({ code: "folder_unavailable", message });
  }
}

/** `OpensteerError.reason` of an Agent home AGENTS.md a Run on the Home would refuse to load. */
export const agentInstructionsUnusable = "agent-instructions-unusable";
/** A local file of at most `agentInstructionsMaxBytes`; the dispatch slot waits for it. */
const agentInstructionsReadTimeoutMs = 5_000;

/** Proxies Agent home file operations to the Home Runner over the authenticated channel. */
export class AgentHomeFiles {
  readonly #reader: RootedFileReader;
  readonly #lifetime = new AbortController();
  readonly #instructionsInFlight = new Map<
    RunnerId,
    {
      readonly controller: AbortController;
      readonly promise: Promise<string | null>;
      waiters: number;
    }
  >();
  readonly options: {
    readonly agentHome: () => Promise<ComputerFolder>;
    readonly transport: HomeFilesTransport;
  };
  constructor(options: AgentHomeFiles["options"]) {
    this.options = options;
    this.#reader = new RootedFileReader({
      computerId: async () => (await options.agentHome()).computerId,
      transport: options.transport,
    });
  }

  async cleanReplies(runnerId: RunnerId, remove: string[]) {
    const reply = await this.options.transport.requestHomeFile(
      runnerId,
      { type: "host.home-files.reply-clean", remove },
      AbortSignal.any([AbortSignal.timeout(30000), this.#lifetime.signal]),
    );
    return reply.ok && reply.data?.kind === "reply-inventory" ? reply.data.keys : [];
  }

  async openReply(
    {
      runnerId,
      runId,
      bindingGeneration,
    }: { runnerId: RunnerId; runId: RunId; bindingGeneration: number },
    folder: string,
    signal: AbortSignal,
  ): Promise<ReplyFolderResult | { reason: "offline" | "unsupported" }> {
    let sent = false;
    try {
      const reply = await this.options.transport.requestHomeFile(
        runnerId,
        {
          type: "host.home-files.reply",
          runId,
          bindingGeneration,
          folder,
        },
        AbortSignal.any([signal, this.#lifetime.signal]),
        () => {
          sent = true;
        },
      );
      if (reply.ok && reply.data?.kind === "reply") return reply.data.result;
    } catch (error) {
      if (!sent && error instanceof OpensteerError) {
        if (error.reason === "unsupported-runner") return { reason: "unsupported" };
        if (error.code === "runner_offline") return { reason: "offline" };
        if (error.code === "folder_unavailable") return { reason: "unavailable" };
      }
    }
    // The destination may already exist. Never retry on another connection
    // or claim the person received just a conversation.
    throw new OperationOutcomeUnknown(
      "The folder may have been copied, but the computer didn’t confirm it.",
    );
  }

  async list(
    input: {
      parentKey: string;
      limit: number;
      cursor?: string;
      expectedRootScope?: string;
      root?: BundleRoot;
    },
    signal = AbortSignal.timeout(15000),
  ): Promise<FolderDirectoryPage> {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    signal.throwIfAborted();
    const home = await this.options.agentHome();
    const segments = folderFileSegments(input.parentKey);
    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (input.cursor) {
      try {
        cursor = cursorSchema.parse(
          JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
        );
      } catch {
        throw badKey();
      }
      if (cursor.parentKey !== input.parentKey) throw badKey();
    }
    const result = await this.options.transport.requestHomeFile(
      home.computerId,
      {
        ...(cursor
          ? { expectedDirectoryRevision: cursor.revision, expectedRootScope: cursor.scope }
          : input.expectedRootScope
            ? { expectedRootScope: input.expectedRootScope }
            : {}),
        limit: input.limit,
        offset: cursor?.offset ?? 0,
        pathSegmentsBase64: segments,
        ...(input.root ? { root: input.root } : {}),
        type: "host.home-files.list",
      },
      signal,
    );
    if (!result.ok || result.data?.kind !== "list") throw mapHomeFileError(result);
    const { listing, rootScope } = result.data;
    return FolderDirectoryPageSchema.parse({
      parentKey: input.parentKey,
      revision: listing.directoryRevision,
      rootScope,
      cursor: listing.hasMore
        ? Buffer.from(
            JSON.stringify({
              scope: rootScope,
              parentKey: input.parentKey,
              revision: listing.directoryRevision,
              offset: listing.nextOffset,
            }),
          ).toString("base64url")
        : null,
      entries: listing.entries.map(({ displayName, nameBase64, revision, ...entry }) => ({
        ...entry,
        ...(revision ? { revision: `${rootScope}.${revision}` } : {}),
        name: displayName,
        key: rootedFileKey([...segments, nameBase64]),
      })),
    });
  }

  /** Names that match in Agent home, or in the task folder `place` names. */
  async search(
    place: { readonly computerId: RunnerId; readonly root?: TaskFileRoot },
    query: string,
    signal: AbortSignal,
  ): Promise<FileSearchResult> {
    const result = await this.options.transport.requestHomeFile(
      place.computerId,
      { ...(place.root ? { root: place.root } : {}), query, type: "host.home-files.search" },
      AbortSignal.any([signal, this.#lifetime.signal]),
    );
    if (!result.ok || result.data?.kind !== "search") throw mapHomeFileError(result);
    return { entries: result.data.entries, incomplete: result.data.incomplete };
  }

  /** One piece of a file for the task folder `place` names, or a look at how much is there. */
  async put(
    place: { readonly computerId: RunnerId; readonly root?: TaskFileRoot },
    { uploadId, name, sizeBytes, offset }: Omit<FilePutInput, "place">,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<FilePieceReceipt> {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    signal.throwIfAborted();
    const { relay, requestHomeFile } = this.options.transport;
    const transfer = bytes.byteLength > 0 ? relay.open(bytes.byteLength) : null;
    const onAbort = () => transfer?.close(asError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    // A computer that has the piece already never fetches it, so nothing waits for this.
    if (transfer)
      void relay
        .upload(transfer.upload.id, transfer.upload.token, {
          name,
          sizeBytes: bytes.byteLength,
          stream: Readable.from([bytes]),
        })
        .catch(() => undefined);
    try {
      const result = await requestHomeFile(
        place.computerId,
        {
          name,
          offset,
          sizeBytes,
          uploadId,
          ...(place.root ? { root: place.root } : {}),
          ...(transfer ? { transfer: transfer.download } : {}),
          type: "host.home-files.put",
        },
        signal,
      );
      if (!result.ok || result.data?.kind !== "put") throw mapHomeFileError(result);
      return { path: result.data.path, received: result.data.received };
    } finally {
      transfer?.close();
      signal.removeEventListener("abort", onAbort);
    }
  }

  async preview(key: string, signal = AbortSignal.timeout(15000)) {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    signal.throwIfAborted();
    const home = await this.options.agentHome();
    const result = await this.options.transport.requestHomeFile(
      home.computerId,
      {
        maxBytes: folderFilePreviewMaxBytes,
        offset: 0,
        pathSegmentsBase64: folderFileSegments(key),
        type: "host.home-files.read",
      },
      signal,
    );
    if (!result.ok || result.data?.kind !== "read")
      throw mapHomeFileError(result, folderFilePreviewMaxBytes);
    const bytes = Buffer.from(result.data.contentBase64, "base64");
    if (
      bytes.byteLength !== result.data.bytesRead ||
      bytes.toString("base64") !== result.data.contentBase64
    )
      throw new OpensteerError({
        code: "folder_unavailable",
        message: "The computer your agents run on returned a file preview Opensteer can’t show",
      });
    return {
      bytes,
      metadata: {
        contentType: "application/octet-stream",
        etag: `"${result.data.metadata.revision}"`,
        modifiedAt: result.data.metadata.modifiedAt,
        sizeBytes: result.data.metadata.sizeBytes,
        truncated: !result.data.eof,
      },
    };
  }

  /**
   * Agent home's AGENTS.md as text, read live on `computerId` (the Agent home computer) by that
   * Runner's own read of it (`readAgentHomeInstructions`), so a Run away from the Home starts with
   * exactly what a Run there loads; null when there is none. Concurrent in-flight reads for the
   * same `computerId` share one Runner round-trip and clear on settlement, preserving live-read
   * semantics with zero staleness. A file that read refuses (too large, not UTF-8, not a regular
   * file, leaving Agent home) throws `agentInstructionsUnusable`, as a Run on the Home fails; a
   * Runner that cannot answer now (offline, not ready, out of time, the file changing while read)
   * throws anything else.
   */
  async instructions(computerId: RunnerId, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) throw signal.reason;
    if (this.#lifetime.signal.aborted) throw this.#lifetime.signal.reason;
    let flight = this.#instructionsInFlight.get(computerId);
    if (!flight) {
      const controller = new AbortController();
      const requestSignal = AbortSignal.any([
        controller.signal,
        this.#lifetime.signal,
        AbortSignal.timeout(agentInstructionsReadTimeoutMs),
      ]);
      const promise = this.#fetchInstructions(computerId, requestSignal).finally(() => {
        if (this.#instructionsInFlight.get(computerId)?.promise === promise) {
          this.#instructionsInFlight.delete(computerId);
        }
      });
      // Prevent unhandled rejection if every caller aborts before the shared read settles.
      void promise.catch(() => undefined);
      flight = { controller, promise, waiters: 0 };
      this.#instructionsInFlight.set(computerId, flight);
    }
    const current = flight;
    current.waiters += 1;
    const callerSignal = AbortSignal.any([signal, this.#lifetime.signal]);
    return await new Promise<string | null>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener("abort", onAbort);
        current.waiters -= 1;
        if (current.waiters === 0) current.controller.abort();
        callback();
      };
      const onAbort = () => finish(() => reject(callerSignal.reason));
      callerSignal.addEventListener("abort", onAbort, { once: true });
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      current.promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  async #fetchInstructions(computerId: RunnerId, signal: AbortSignal): Promise<string | null> {
    signal.throwIfAborted();
    const result = await this.options.transport.requestHomeFile(
      computerId,
      { type: "host.home-files.instructions" },
      signal,
    );
    if (result.ok && result.data?.kind === "instructions") return result.data.text;
    // The Runner answers a file its read refuses with these two; every other answer (a fence that
    // moved, a busy or unready Runner, a file changing while read) may succeed when asked again.
    if (!result.ok && (result.errorCode === "bad_request" || result.errorCode === "file_too_large"))
      throw new OpensteerError({
        code: "bad_request",
        reason: agentInstructionsUnusable,
        message: result.message ?? "Agent home instructions cannot be used",
      });
    throw new OpensteerError({
      code: "folder_unavailable",
      message: result.message ?? "The Home computer could not read Agent home's AGENTS.md",
    });
  }

  async download(
    key: string,
    signal = AbortSignal.timeout(60000),
    purpose?: "app-html" | "ui-build",
    expectedRevision?: string,
    root?: BundleRoot,
  ): Promise<Response> {
    const operation = new AbortController();
    signal = AbortSignal.any([signal, this.#lifetime.signal, operation.signal]);
    signal.throwIfAborted();
    const home = await this.options.agentHome();
    signal.throwIfAborted();
    const segments = folderFileSegments(key);
    const { relay, requestHomeFile } = this.options.transport;
    const maxBytes =
      purpose === "ui-build"
        ? uiBuildMaximumBytes
        : purpose === "app-html"
          ? appMaxBytes
          : homeFilesMaxBytes;
    const expected = expectedRevision ? parseScopedRevision(expectedRevision) : undefined;
    const transfer = relay.open(maxBytes);
    const onAbort = () =>
      transfer.close(
        signal.reason instanceof Error ? signal.reason : new Error("File download was aborted"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const sending = requestHomeFile(
      home.computerId,
      {
        pathSegmentsBase64: segments,
        ...(expected
          ? { expectedRootScope: expected.rootScope, expectedFileRevision: expected.fileRevision }
          : {}),
        ...(purpose ? { purpose } : {}),
        ...(root ? { root } : {}),
        transfer: transfer.upload,
        type: "host.home-files.download",
      },
      signal,
    ).then((result) => {
      if (!result.ok || result.data?.kind !== "download") throw mapHomeFileError(result, maxBytes);
      return result.data;
    });
    void sending.catch((error) => transfer.close(asError(error)));
    let incoming: Awaited<ReturnType<typeof relay.download>>;
    try {
      incoming = await relay.download(transfer.download.id, transfer.download.token, signal);
    } catch (error) {
      transfer.close(asError(error));
      signal.removeEventListener("abort", onAbort);
      await sending.catch(() => undefined);
      throw error;
    }
    const iterator = incoming.stream[Symbol.asyncIterator]();
    let size = 0;
    let finalized = false;
    const cleanup = (failure?: Error) => {
      if (finalized) return;
      finalized = true;
      incoming.settled(failure);
      transfer.close(failure);
      signal.removeEventListener("abort", onAbort);
      if (failure) operation.abort(failure);
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          signal.throwIfAborted();
          const next = await iterator.next();
          if (next.done) {
            if (size !== incoming.sizeBytes) throw new Error("File transfer size changed");
            incoming.settled();
            if ((await sending).length !== size) throw new Error("File transfer size changed");
            cleanup();
            controller.close();
            return;
          }
          const chunk = next.value;
          const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
          size += bytes.byteLength;
          if (size > incoming.sizeBytes)
            throw new Error("File transfer exceeded its declared size");
          controller.enqueue(bytes);
        } catch (error) {
          const failure = asError(error);
          cleanup(failure);
          await sending.catch(() => undefined);
          controller.error(failure);
        }
      },
      async cancel(reason) {
        const failure = reason instanceof Error ? reason : new Error("File download cancelled");
        cleanup(failure);
        await iterator.return?.().catch(() => undefined);
        await sending.catch(() => undefined);
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(incoming.sizeBytes),
      },
    });
  }

  async writeDirectory(
    input: {
      readonly directory: string;
      readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
      readonly maxBytes?: number;
    },
    signal = AbortSignal.timeout(60000),
  ): Promise<void> {
    signal = AbortSignal.any([signal, this.#lifetime.signal]);
    signal.throwIfAborted();
    const maxBytes = input.maxBytes ?? homeFilesExportMaxBytes;
    const bundle = encodeHomeFileExportBundle({
      directory: input.directory,
      files: input.files,
      maxBytes,
    });
    const home = await this.options.agentHome();
    signal.throwIfAborted();
    const { relay, requestHomeFile } = this.options.transport;
    const transfer = relay.open();
    const onAbort = () =>
      transfer.close(
        signal.reason instanceof Error ? signal.reason : new Error("File export was aborted"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const uploading = relay.upload(transfer.upload.id, transfer.upload.token, {
      name: "plugin-export.bin",
      sizeBytes: bundle.byteLength,
      stream: Readable.from([bundle]),
    });
    void uploading.catch((error) => transfer.close(asError(error)));
    try {
      const result = await requestHomeFile(
        home.computerId,
        {
          directory: input.directory,
          maxBytes,
          transfer: transfer.download,
          type: "host.home-files.write",
        },
        signal,
      );
      if (!result.ok || result.data?.kind !== "write") throw mapHomeFileError(result, maxBytes);
      await uploading;
    } finally {
      transfer.close();
      signal.removeEventListener("abort", onAbort);
      await uploading.catch(() => undefined);
    }
  }

  resolveAbsolutePath(...args: Parameters<RootedFileReader["resolveAbsolutePath"]>) {
    return this.#reader.resolveAbsolutePath(...args);
  }
  resolvePath(...args: Parameters<RootedFileReader["resolvePath"]>) {
    return this.#reader.resolvePath(...args);
  }
  read(...args: Parameters<RootedFileReader["read"]>) {
    return this.#reader.read(...args);
  }
  readContent(...args: Parameters<RootedFileReader["readContent"]>) {
    return this.#reader.readContent(...args);
  }
  close() {
    this.#reader.close();
    this.#lifetime.abort(new Error("Home file access closed."));
  }
}
