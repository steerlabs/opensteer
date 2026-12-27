import type { ReplyFolders } from "./reply-folders.js";
import { interfaceUpdates, updateInterface } from "./interface-update.js";
import { createHash } from "node:crypto";
import { appMaxBytes, isAbsoluteThreadFolder, normalizeThreadFolder } from "@opensteer/core";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeHomeFileExportBundle,
  filePieceMaxBytes,
  homeFilesExportManifestMaxBytes,
  homeFilesExportMaxBytes,
  homeFilesMaxBytes,
  uiBuildMaximumBytes,
  homeFilesMaxFrameBytes,
  runFileNameHeader,
  runFileProofHeader,
  type RunFileTransferBinding,
  runFileTransferContentType,
  runFileTransferPath,
  type HomeDirectoryIdentity,
  type HomeFileErrorCode,
  type HomeFileRootKind,
  type HostHomeFileRequest,
  type RunnerHomeFileData,
  type RunFileTransfer,
} from "@opensteer/protocol";
import type { HostTransport } from "@opensteer/runner-client";
import { isNetworkPath } from "@opensteer/shared/fileHref";
import {
  NativeFsHelper,
  NativeFsHelperError,
  type NativeDirectoryIdentity,
} from "@opensteer/shared/files/native-fs-helper";
import { attachmentFileName } from "../attachments/attachment-cache.js";
import {
  AgentInstructionsError,
  agentInstructionsErrorMessage,
  isOutsideRoot,
  readAgentHomeInstructions,
  resolveTaskFolder,
} from "./agent-home.js";
import { AgentHomeCopy } from "./agent-home-copy.js";
import { AgentHomeHandoverError, AgentHomePacker } from "./agent-home-handover.js";
import { BroughtFiles, diskFull } from "./brought-files.js";
import { FileSearch } from "./file-search.js";

/** Where a file a person brings to a task goes, in the folder the task works in. */
const broughtFolder = "Uploads";
const outputImageFilenamePattern = /^[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp|avif|svg)$/u;

export class HomeFilesError extends Error {
  readonly code: HomeFileErrorCode;
  readonly sizeBytes: number | undefined;

  constructor(code: HomeFileErrorCode, message: string, sizeBytes?: number) {
    super(message);
    this.name = "HomeFilesError";
    this.code = code;
    this.sizeBytes = sizeBytes;
  }
}

export type HomeFileOperationRequest = Exclude<
  HostHomeFileRequest,
  { readonly type: "host.home-files.cancel" }
>;

/**
 * Names a root and the folder found there to the Host, which keeps it in cursors and revisions: it
 * must stay as it is. The native helper computes the same.
 */
export function homeFileRootScope(root: string, identity: NativeDirectoryIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([root, identity]))
    .digest("base64url");
}

function encodeRootedFileKey(segments: readonly string[]): string {
  return Buffer.concat(
    segments.flatMap((segment, index) => [
      ...(index ? [Buffer.from([0])] : []),
      Buffer.from(segment, "base64url"),
    ]),
  ).toString("base64url");
}

function validateRelativeSegments(value: string): string[] {
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\") ||
        segment.includes("\0"),
    )
  ) {
    throw new HomeFilesError("bad_request", "Use a relative path inside Agent home");
  }
  return segments;
}

function mapHelperError(error: unknown): HomeFilesError {
  if (error instanceof HomeFilesError) return error;
  if (error instanceof NativeFsHelperError) {
    switch (error.code) {
      case "not-found":
        return new HomeFilesError("not_found", error.message);
      case "revision-mismatch":
      case "directory-revision-mismatch":
      case "file-revision-mismatch":
      case "root-replaced":
      case "concurrent-modification":
        return new HomeFilesError("revision_mismatch", error.message);
      case "already-exists":
      case "symlink-denied":
      case "not-regular":
      case "not-directory":
      case "cross-device":
      case "outside-workspace":
        return new HomeFilesError("conflict", error.message);
      case "invalid-request":
      case "invalid-path":
      case "invalid-root":
      case "invalid-root-policy":
        return new HomeFilesError("bad_request", error.message);
      case "file-too-large":
      case "too-large":
        return new HomeFilesError("file_too_large", error.message);
      default:
        return new HomeFilesError("unavailable", error.message);
    }
  }
  return new HomeFilesError(
    "unavailable",
    error instanceof Error && error.message
      ? error.message.slice(0, 500)
      : "Agent home file operation failed",
  );
}

export interface HomeFilesTransferClient {
  upload(
    transfer: RunFileTransfer,
    file: {
      readonly body: AsyncIterable<Uint8Array>;
      readonly size: number;
      readonly name: string;
    },
    signal: AbortSignal,
    binding: RunFileTransferBinding,
  ): Promise<void>;
  download(
    transfer: RunFileTransfer,
    maxBytes: number,
    signal: AbortSignal,
    binding: RunFileTransferBinding,
  ): Promise<Buffer>;
}

export function createHttpHomeFilesTransferClient(
  hostTransport: HostTransport,
  proof?: (
    binding: RunFileTransferBinding,
    id: string,
    method: "GET" | "PUT",
  ) => string | undefined,
): HomeFilesTransferClient {
  const headers = (
    transfer: RunFileTransfer,
    binding: RunFileTransferBinding,
    method: "GET" | "PUT",
  ) => {
    const signature = proof?.(binding, transfer.id, method);
    return {
      authorization: `Bearer ${transfer.token}`,
      ...(signature ? { [runFileProofHeader]: signature } : {}),
    };
  };
  return {
    async upload(transfer, file, signal, binding) {
      const response = await hostTransport.request(runFileTransferPath(transfer.id), {
        headers: {
          ...headers(transfer, binding, "PUT"),
          "content-type": runFileTransferContentType,
          "content-length": String(file.size),
          [runFileNameHeader]: encodeURIComponent(file.name),
        },
        signal,
        upload: boundedStream(file.body, file.size, signal),
      });
      response.destroy();
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        throw new HomeFilesError("unavailable", "File transfer upload failed");
      }
    },
    async download(transfer, maxBytes, signal, binding) {
      const response = await hostTransport.request(runFileTransferPath(transfer.id), {
        headers: headers(transfer, binding, "GET"),
        signal,
      });
      try {
        if (response.statusCode !== 200) {
          throw new HomeFilesError("unavailable", "File transfer download failed");
        }
        const declared = Number(response.headers["content-length"]);
        if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) {
          throw new HomeFilesError("file_too_large", "File transfer exceeds its byte limit");
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of response) {
          signal.throwIfAborted();
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += bytes.byteLength;
          if (total > declared || total > maxBytes) {
            throw new HomeFilesError("file_too_large", "File transfer exceeded its declared size");
          }
          chunks.push(bytes);
        }
        if (total !== declared) {
          throw new HomeFilesError("unavailable", "File transfer ended before its declared size");
        }
        return Buffer.concat(chunks, total);
      } finally {
        response.destroy();
      }
    },
  };
}

/**
 * Answers Host-initiated Agent-home file operations on the hosting Runner using the
 * local root-pinned, no-follow native helper.
 */
export class HomeFilesHandler {
  readonly #replyFolders: ReplyFolders | undefined;
  readonly #helper: NativeFsHelper;
  readonly #dataDirectory: string;
  readonly #homeDirectory: string | undefined;
  readonly #transfers: HomeFilesTransferClient | undefined;
  readonly #packer: AgentHomePacker;
  readonly #copy: AgentHomeCopy;
  readonly #search = new FileSearch();
  readonly #brought: BroughtFiles;
  #agentHomePath: string | undefined;

  constructor(options: {
    readonly replyFolders?: ReplyFolders | undefined;
    readonly dataDirectory: string;
    readonly helperBinary: string;
    readonly hostTransport?: HostTransport;
    readonly transfers?: HomeFilesTransferClient;
    readonly homeDirectory?: string;
    readonly agentHomePath?: string;
  }) {
    this.#replyFolders = options.replyFolders;
    this.#dataDirectory = options.dataDirectory;
    this.#homeDirectory = options.homeDirectory;
    this.#agentHomePath = options.agentHomePath;
    this.#transfers =
      options.transfers ??
      (options.hostTransport
        ? createHttpHomeFilesTransferClient(options.hostTransport)
        : undefined);
    this.#helper = new NativeFsHelper({
      binary: options.helperBinary,
      rootPolicy: "managed-local",
      timeoutMilliseconds: 60_000,
    });
    this.#packer = new AgentHomePacker({ dataDirectory: options.dataDirectory });
    this.#brought = new BroughtFiles(join(options.dataDirectory, "brought-files"));
    this.#copy = new AgentHomeCopy(options.dataDirectory);
  }

  /** Ends a copy of Agent home still being read, with the connection that asked for it. */
  async close(): Promise<void> {
    await Promise.all([this.#packer.close(), this.#copy.close()]);
  }

  async initializeAgentHome(
    canonicalPath: string,
    signal: AbortSignal,
  ): Promise<HomeDirectoryIdentity> {
    const identity = await this.#helper.directoryIdentity(
      { root: canonicalPath, path: "." },
      signal,
    );
    this.#agentHomePath = canonicalPath;
    return identity;
  }

  async handle(
    request: HomeFileOperationRequest,
    signal: AbortSignal,
  ): Promise<RunnerHomeFileData> {
    signal.throwIfAborted();
    try {
      switch (request.type) {
        case "host.home-files.reply-clean":
          return {
            kind: "reply-inventory",
            keys: (await this.#replyFolders?.clean(this.#home(), request.remove, signal)) ?? [],
          };
        case "host.home-files.reply":
          return {
            kind: "reply",
            result: (await this.#replyFolders?.open(
              this.#home(),
              request,
              request.folder,
              signal,
            )) ?? { reason: "unavailable" },
          };
        case "host.home-files.list":
          return await this.#list(request, signal);
        case "host.home-files.read":
          return await this.#read(request, signal);
        case "host.home-files.resolve":
          return await this.#resolve(request, signal);
        case "host.home-files.search": {
          const { root } = await this.#pinRoot(request.root ?? "agent-home", signal);
          return { kind: "search", ...(await this.#search.find(root, request.query, signal)) };
        }
        case "host.home-files.download":
          return await this.#download(request, signal);
        case "host.home-files.write":
          return await this.#write(request, signal);
        case "host.home-files.put":
          return await this.#put(request, signal);
        case "host.home-files.instructions":
          return await this.#instructions(signal);
        case "host.home-files.interface":
          if (!this.#agentHomePath)
            throw new HomeFilesError("unavailable", "Agent home is not ready.");
          return await updateInterface(
            {
              home: this.#agentHomePath,
              updates: interfaceUpdates(this.#dataDirectory),
              keep: (directory, name, bytes) => this.#keep(directory, name, bytes, signal),
            },
            request.custom,
            request.release,
            signal,
          );
        case "host.home-files.pack":
          return await this.#pack(request, signal);
        case "host.home-files.copy":
          return await this.#copy.answer(this.#home(), request, this.#transferring(), signal);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AgentHomeHandoverError)
        throw new HomeFilesError(error.code, error.message);
      throw mapHelperError(error);
    }
  }

  /**
   * Agent home's AGENTS.md by the read a Run here makes, so a Run away from the Home starts with
   * exactly what it would have here. Only a read that may succeed when asked again (Agent home not
   * ready yet, AGENTS.md changing while read) is `revision_mismatch` or `unavailable`; a file the
   * read refuses is `file_too_large` or `bad_request`, as a Run here would fail.
   */
  async #instructions(
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "instructions" }>> {
    const home = this.#agentHomePath;
    if (!home) throw new HomeFilesError("unavailable", "Agent home is not ready on this computer");
    try {
      const read = await readAgentHomeInstructions(home);
      signal.throwIfAborted();
      return { kind: "instructions", text: read?.text ?? null };
    } catch (error) {
      signal.throwIfAborted();
      const message = agentInstructionsErrorMessage(error);
      if (error instanceof AgentInstructionsError && error.reason === "changed")
        throw new HomeFilesError("revision_mismatch", message);
      if (error instanceof AgentInstructionsError && error.reason === "too-large")
        throw new HomeFilesError("file_too_large", message);
      throw new HomeFilesError("bad_request", message);
    }
  }

  async #root(
    rootKind: HomeFileRootKind,
    signal: AbortSignal,
    options: { readonly createMissing?: boolean } = {},
  ): Promise<string> {
    let root =
      rootKind === "output-images"
        ? join(this.#dataDirectory, "images")
        : rootKind === "interface-update"
          ? interfaceUpdates(this.#dataDirectory)
          : this.#agentHomePath;
    if (typeof rootKind === "object") {
      if (rootKind.workspace === "away") root = join(this.#dataDirectory, "workspace");
      if (rootKind.folder) {
        if (!root)
          throw new HomeFilesError("unavailable", "Agent home is not ready on this computer");
        root = await resolveTaskFolder(
          rootKind.workspace === "home" ? root : null,
          rootKind.folder,
          signal,
          options,
        );
      }
    }
    if (!root) {
      throw new HomeFilesError("unavailable", "Agent home is not ready on this computer");
    }
    return root;
  }

  /** Names a root before several operations, or one that reads no file, are done in it. */
  async #pinRoot(
    rootKind: HomeFileRootKind,
    signal: AbortSignal,
    options: { readonly createMissing?: boolean } = {},
  ) {
    const root = await this.#root(rootKind, signal, options);
    const expectedRootIdentity = await this.#helper.directoryIdentity({ root, path: "." }, signal);
    return { root, expectedRootIdentity, rootScope: homeFileRootScope(root, expectedRootIdentity) };
  }

  #assertOutputImageSegment(rootKind: HomeFileRootKind, segments: readonly string[]): void {
    if (rootKind !== "output-images") return;
    if (segments.length !== 1) {
      throw new HomeFilesError("bad_request", "Output image path must be a single file name");
    }
    const name = Buffer.from(segments[0]!, "base64url").toString("utf8");
    if (!outputImageFilenamePattern.test(name)) {
      throw new HomeFilesError("bad_request", "Invalid output image name");
    }
  }

  async #list(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.list" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "list" }>> {
    const root = await this.#root(request.root ?? "agent-home", signal);
    const listing = await this.#helper.filesList(
      {
        root,
        ...(request.expectedRootScope ? { expectedRootScope: request.expectedRootScope } : {}),
        pathSegmentsBase64: request.pathSegmentsBase64,
        limit: request.limit,
        offset: request.offset,
        ...(request.expectedDirectoryRevision
          ? { expectedDirectoryRevision: request.expectedDirectoryRevision }
          : {}),
      },
      signal,
    );
    const entries = [...listing.entries];
    let hasMore = listing.hasMore;
    let nextOffset = listing.nextOffset;
    while (
      entries.length > 1 &&
      Buffer.byteLength(
        JSON.stringify({
          directoryRevision: listing.directoryRevision,
          entries,
          hasMore,
          nextOffset,
        }),
        "utf8",
      ) > homeFilesMaxFrameBytes
    ) {
      entries.pop();
      hasMore = true;
      nextOffset = request.offset + entries.length;
    }
    return {
      kind: "list",
      listing: {
        directoryRevision: listing.directoryRevision,
        entries,
        hasMore,
        nextOffset,
      },
      rootScope: homeFileRootScope(root, listing.rootIdentity),
    };
  }

  async #read(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.read" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "read" }>> {
    const rootKind = request.root ?? "agent-home";
    this.#assertOutputImageSegment(rootKind, request.pathSegmentsBase64);
    const root = await this.#root(rootKind, signal);
    const result = await this.#helper.filesReadRange(
      {
        root,
        ...(request.expectedRootScope ? { expectedRootScope: request.expectedRootScope } : {}),
        pathSegmentsBase64: request.pathSegmentsBase64,
        offset: request.offset,
        maxBytes: request.maxBytes,
        ...(request.expectedFileRevision
          ? { expectedFileRevision: request.expectedFileRevision }
          : {}),
      },
      signal,
    );
    return {
      kind: "read",
      bytesRead: result.bytesRead,
      contentBase64: result.bytes.toString("base64"),
      eof: result.eof,
      metadata: result.metadata,
      offset: result.offset,
      rootScope: homeFileRootScope(root, result.rootIdentity),
    };
  }

  async #resolve(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.resolve" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "resolve" }>> {
    const root = await this.#root(request.root ?? "agent-home", signal);
    const allowRelative = request.allowRelative === true;
    const allowTilde = request.allowTilde === true;
    let value = request.path;
    if (/^file:/iu.test(value)) {
      if (
        value
          .replace(/%2e/giu, ".")
          .split(/[/\\]/u)
          .some((part) => part === "." || part === "..")
      ) {
        throw new HomeFilesError("not_found", "File unavailable");
      }
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new HomeFilesError("not_found", "File unavailable");
      }
      if (
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash ||
        (url.hostname && url.hostname !== "localhost")
      ) {
        throw new HomeFilesError("not_found", "File unavailable");
      }
      try {
        value = fileURLToPath(url);
      } catch {
        throw new HomeFilesError("not_found", "File unavailable");
      }
    } else if (/^[a-z][a-z\d+.-]*:/iu.test(value) && !/^[a-z]:[/\\]/iu.test(value)) {
      throw new HomeFilesError("not_found", "File unavailable");
    }
    if (
      /\p{Cc}/u.test(value) ||
      isAbsoluteThreadFolder(value) !== isAbsolute(value) ||
      (process.platform !== "win32" && value.includes("\\")) ||
      isNetworkPath(value) ||
      value.split(/[/\\]/u).some((part) => part === "..")
    ) {
      throw new HomeFilesError("not_found", "File unavailable");
    }
    let expanded = false;
    if (value.startsWith("~/")) {
      if (!allowTilde) throw new HomeFilesError("not_found", "File unavailable");
      value = join(this.#homeDirectory ?? homedir(), value.slice(2));
      expanded = true;
    } else if (!isAbsolute(value)) {
      if (!allowRelative) throw new HomeFilesError("not_found", "File unavailable");
      value = join(root, value);
      expanded = true;
    } else if (!allowRelative && value.split(/[/\\]/u).some((part) => part === ".")) {
      throw new HomeFilesError("not_found", "File unavailable");
    }
    const candidate = expanded || allowRelative ? normalize(value) : value;
    if (!isAbsolute(candidate) || isNetworkPath(candidate)) {
      throw new HomeFilesError("not_found", "File unavailable");
    }
    // The configured folder may itself be an alias. Strip that exact prefix too,
    // but only open descendants through the same pinned, canonical directory.
    let rel = relative(root, candidate);
    if (typeof request.root === "object" && request.root.folder) {
      const folder = normalizeThreadFolder(request.root.folder);
      if (folder) {
        const alias = isAbsolute(folder)
          ? folder
          : this.#agentHomePath && join(this.#agentHomePath, folder);
        if (alias && alias !== root) {
          const fromAlias = relative(alias, candidate);
          if (!isOutsideRoot(fromAlias)) rel = fromAlias;
        }
      }
    }
    if (!rel || isOutsideRoot(rel)) {
      throw new HomeFilesError("not_found", "File unavailable");
    }
    const rawParts = rel.split(sep);
    if (rawParts.some((part) => !part || part === "." || part === "..")) {
      throw new HomeFilesError("not_found", "File unavailable");
    }
    const segments = rawParts.map((part) => Buffer.from(part).toString("base64url"));
    const key = encodeRootedFileKey(segments);
    const probe = await this.#helper.filesReadRange(
      { root, pathSegmentsBase64: segments, offset: 0, maxBytes: 1 },
      signal,
    );
    return {
      kind: "resolve",
      key,
      metadata: probe.metadata,
      name: basename(candidate),
      rootScope: homeFileRootScope(root, probe.rootIdentity),
    };
  }

  /** The next part of one copy of the whole Agent home, for a move or a backup. */
  async #pack(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.pack" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "pack" }>> {
    return this.#packer.pack(this.#home(), request, this.#transferring(), signal);
  }

  #home(): string {
    if (!this.#agentHomePath)
      throw new HomeFilesError("unavailable", "Agent home is not ready on this computer");
    return this.#agentHomePath;
  }

  #transferring(): HomeFilesTransferClient {
    if (!this.#transfers)
      throw new HomeFilesError("unavailable", "File transfer transport is unavailable");
    return this.#transfers;
  }

  async #download(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.download" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "download" }>> {
    if (!this.#transfers) {
      throw new HomeFilesError("unavailable", "File transfer transport is unavailable");
    }
    const rootKind = request.root ?? "agent-home";
    this.#assertOutputImageSegment(rootKind, request.pathSegmentsBase64);
    const root = await this.#root(rootKind, signal);
    const purposeLimit =
      request.purpose === "ui-build"
        ? uiBuildMaximumBytes
        : request.purpose === "app-html"
          ? appMaxBytes
          : homeFilesMaxBytes;
    const maxBytes = Math.min(request.maxBytes ?? purposeLimit, purposeLimit);
    const download = await this.#helper.filesDownload(
      {
        root,
        ...(request.expectedRootScope ? { expectedRootScope: request.expectedRootScope } : {}),
        pathSegmentsBase64: request.pathSegmentsBase64,
        offset: request.range?.offset ?? 0,
        length: request.range?.length ?? 0,
        ...(request.expectedFileRevision
          ? { expectedFileRevision: request.expectedFileRevision }
          : {}),
      },
      signal,
    );
    try {
      if (download.length > maxBytes) {
        download.stream.destroy();
        throw new HomeFilesError(
          "file_too_large",
          `File is ${download.length} bytes; limit is ${maxBytes} bytes`,
          download.length,
        );
      }
      const rawName = Buffer.from(request.pathSegmentsBase64.at(-1)!, "base64url").toString("utf8");
      await this.#transfers.upload(
        request.transfer,
        {
          body: download.stream,
          name: attachmentFileName(rawName),
          size: download.length,
        },
        signal,
        request,
      );
      return {
        kind: "download",
        length: download.length,
        metadata: download.metadata,
        rootScope: homeFileRootScope(root, download.rootIdentity),
      };
    } finally {
      download.stream.destroy();
    }
  }

  async #put(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.put" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "put" }>> {
    const { transfer } = request;
    const transfers = this.#transfers;
    if (transfer && !transfers)
      throw new HomeFilesError("unavailable", "File transfer transport is unavailable");
    // A file can come before its task starts, which is what makes the folder otherwise.
    const { root, expectedRootIdentity } = await this.#pinRoot(
      request.root ?? "agent-home",
      signal,
      { createMissing: true },
    );
    try {
      const { received, name } = await this.#brought.put({
        folder: async () => {
          const folder = { root, path: broughtFolder, expectedRootIdentity };
          await this.#helper.createDirectory(folder, signal).catch((error: unknown) => {
            if (!(error instanceof NativeFsHelperError && error.code === "already-exists"))
              throw error;
          });
          // Pinned and never through a link, whoever made it.
          await this.#helper.directoryIdentity({ root, path: broughtFolder }, signal);
          return join(root, broughtFolder);
        },
        name: attachmentFileName(request.name),
        offset: request.offset,
        read: transfer
          ? () => transfers!.download(transfer, filePieceMaxBytes, signal, request)
          : null,
        sizeBytes: request.sizeBytes,
        uploadId: request.uploadId,
      });
      return { kind: "put", path: name === null ? null : `${broughtFolder}/${name}`, received };
    } catch (error) {
      if (diskFull(error))
        throw new HomeFilesError("disk_full", "There is no room for this file on this computer.");
      if (error instanceof RangeError) throw new HomeFilesError("bad_request", error.message);
      throw error;
    }
  }

  async #write(
    request: Extract<HomeFileOperationRequest, { readonly type: "host.home-files.write" }>,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "write" }>> {
    if (!this.#transfers) {
      throw new HomeFilesError("unavailable", "File transfer transport is unavailable");
    }
    validateRelativeSegments(request.directory);
    const { root, expectedRootIdentity, rootScope } = await this.#pinRoot("agent-home", signal);
    const maxBytes = Math.min(request.maxBytes, homeFilesExportMaxBytes);
    const bundleBytes = await this.#transfers.download(
      request.transfer,
      4 + homeFilesExportManifestMaxBytes + maxBytes,
      signal,
      request,
    );
    let bundle: ReturnType<typeof decodeHomeFileExportBundle>;
    try {
      bundle = decodeHomeFileExportBundle(bundleBytes, maxBytes);
    } catch (error) {
      throw new HomeFilesError(
        "bad_request",
        error instanceof Error ? error.message : "Invalid export bundle",
      );
    }
    if (bundle.directory !== request.directory) {
      throw new HomeFilesError("bad_request", "Export directory does not match transfer manifest");
    }
    const entries = bundle.files.map((file) => ({
      bytes: file.bytes,
      segments: validateRelativeSegments(file.path),
    }));
    await this.#helper.createDirectory(
      { root, path: request.directory, expectedRootIdentity },
      signal,
    );
    const created = new Set([request.directory]);
    for (const { segments, bytes } of entries) {
      let parent = request.directory;
      for (const segment of segments.slice(0, -1)) {
        parent += "/" + segment;
        if (!created.has(parent)) {
          await this.#helper.createDirectory({ root, path: parent, expectedRootIdentity }, signal);
          created.add(parent);
        }
      }
      await this.#helper.writeBinary(
        {
          root,
          path: parent + "/" + segments.at(-1)!,
          contentBase64: Buffer.from(bytes).toString("base64"),
          expectedRootIdentity,
        },
        signal,
      );
    }
    return {
      kind: "write",
      filesWritten: entries.length,
      rootScope,
    };
  }

  /** A new file in a folder of Agent home, through no link that a task put in the way. */
  async #keep(
    directory: string,
    name: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<void> {
    const { root, expectedRootIdentity } = await this.#pinRoot("agent-home", signal);
    await this.#helper
      .createDirectory({ root, path: directory, expectedRootIdentity }, signal)
      .catch((error: unknown) => {
        if (!(error instanceof NativeFsHelperError && error.code === "already-exists")) throw error;
      });
    await this.#helper.writeBinary(
      {
        root,
        path: `${directory}/${name}`,
        contentBase64: Buffer.from(bytes).toString("base64"),
        expectedRootIdentity,
      },
      signal,
    );
  }
}

async function* boundedStream(
  body: AsyncIterable<Uint8Array>,
  size: number,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  if (size > homeFilesMaxBytes) {
    throw new HomeFilesError("file_too_large", "File exceeds maximum transfer size", size);
  }
  let total = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    total += chunk.byteLength;
    if (total > size || total > homeFilesMaxBytes) {
      throw new HomeFilesError("conflict", "File size changed during transfer");
    }
    yield chunk;
  }
  signal.throwIfAborted();
  if (total !== size) {
    throw new HomeFilesError("unavailable", "File transfer was incomplete");
  }
}
