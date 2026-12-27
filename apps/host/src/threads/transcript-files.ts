import { isPlayableMedia, visualMediaType } from "@opensteer/shared/transcriptMedia";
import { TextDecoder } from "node:util";
import {
  filePieceMaxBytes,
  rpcSuccess,
  TranscriptFileContentSchema,
  fileOpenResponse,
  transcriptFileContentMaxBytes,
  transcriptFilePreviewMaxBytes,
  type HostApiServerContext,
  type FilePutAnswer,
  type FilePutInput,
  type FileSearchAnswer,
  type FileSearchInput,
  type TranscriptFileOpenInput,
  type TranscriptFileOpen,
  type TranscriptFileContentInput,
} from "@opensteer/protocol";
import { OpensteerError, type RunnerId } from "@opensteer/core";
import { requireSession } from "../server/rpc-context.js";
import { AssetService } from "../assets/asset-service.js";
import { AgentHomeFiles } from "./agent-home-files.js";
import { TranscriptFileAccess, type FileActor } from "./transcript-file-access.js";
import { ComputerWoke, fileUnavailable } from "./rooted-file-reader.js";

async function onceAwake<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ComputerWoke)) throw error;
  }
  return read().catch((error: unknown) => {
    throw error instanceof ComputerWoke ? fileUnavailable() : error;
  });
}

/** Why a task's folder cannot be reached, where that is what went wrong. */
function folderAway(
  error: OpensteerError,
): "asleep" | "offline" | "unavailable" | "update-required" | null {
  if (error.code === "runner_offline")
    return error.reason === "device-asleep" ? "asleep" : "offline";
  if (error.reason === "unsupported-runner") return "update-required";
  return error.code === "not_found" || error.code === "folder_unavailable" ? "unavailable" : null;
}

export class TranscriptFiles {
  readonly access: TranscriptFileAccess;
  readonly assets: AssetService;
  /** For what the person opens or brings: it starts a sleeping computer. Searching does not. */
  readonly #opening: TranscriptFileAccess;
  constructor(access: TranscriptFileAccess, assets: AssetService, opening = access) {
    this.access = access;
    this.assets = assets;
    this.#opening = opening;
  }
  // Waking invalidates the earlier read of the task and its grants.
  withAwakeHome<T>(read: (home: AgentHomeFiles) => Promise<T>) {
    return onceAwake(() => read(this.#opening.options.home));
  }
  open(input: TranscriptFileOpenInput, actor: FileActor, signal?: AbortSignal) {
    return onceAwake(() => this.#open(input, actor, signal));
  }
  async #open(
    input: TranscriptFileOpenInput,
    actor: FileActor,
    signal?: AbortSignal,
  ): Promise<TranscriptFileOpen> {
    try {
      const context = { userId: actor.userId, threadId: input.threadId };
      const f = await this.#opening.resolve(input.source, context, signal);
      if (!f) return { status: "unavailable" };
      if (f.mediaType.startsWith("image/") && f.mediaType !== "image/svg+xml") {
        const image = await this.assets.urlForResource(f, "preview", actor, input.threadId, signal);
        return fileOpenResponse(input).parse({
          status: "ok",
          ...f,
          preview: image.status === "ok" ? { kind: "image", image } : { kind: "download" },
        });
      }
      if (isPlayableMedia(f.mediaType) || f.mediaType === visualMediaType)
        return fileOpenResponse(input).parse({
          status: "ok",
          ...f,
          preview: { kind: "download" },
        });
      const { bytes, metadata } = await this.#opening.read(
        f.resource,
        context,
        { maxBytes: transcriptFilePreviewMaxBytes },
        signal,
      );
      let preview: { kind: "download" } | { kind: "text"; text: string; truncated: boolean } = {
        kind: "download",
      };
      if (!bytes.includes(0) && !bytes.some((b) => b < 32 && ![9, 10, 12, 13].includes(b))) {
        try {
          const decoder = new TextDecoder("utf-8", { fatal: true });
          const text = decoder.decode(bytes, { stream: metadata.truncated });
          preview = { kind: "text", text, truncated: metadata.truncated };
        } catch {
          /* Binary and invalid UTF-8 are download-only. */
        }
      }
      return fileOpenResponse(input).parse({ status: "ok", ...f, preview });
    } catch (e) {
      signal?.throwIfAborted();
      if (e instanceof OpensteerError && e.code === "runner_offline")
        return { status: "unavailable", offline: true };
      if (e instanceof OpensteerError && e.code === "not_found") return { status: "unavailable" };
      throw e;
    }
  }
  async search(
    input: FileSearchInput,
    actor: FileActor,
    signal: AbortSignal,
  ): Promise<FileSearchAnswer> {
    try {
      const found = await this.access.search(input, actor.userId, signal);
      return found ? { status: "ok", ...found } : { status: "unavailable" };
    } catch (e) {
      signal.throwIfAborted();
      const status = e instanceof OpensteerError && folderAway(e);
      if (!status) throw e;
      return { status };
    }
  }
  async put(
    input: FilePutInput,
    bytes: Uint8Array,
    actor: FileActor,
    signal: AbortSignal,
  ): Promise<FilePutAnswer> {
    try {
      const receipt = await onceAwake(() => this.#opening.put(input, bytes, actor.userId, signal));
      return receipt ? { status: "ok", ...receipt } : { status: "unavailable" };
    } catch (e) {
      signal.throwIfAborted();
      if (!(e instanceof OpensteerError)) throw e;
      if (e.reason === "disk-full") return { status: "disk-full" };
      const status = folderAway(e);
      if (!status) throw e;
      return { status };
    }
  }
  async content(input: TranscriptFileContentInput, actor: FileActor, signal?: AbortSignal) {
    const result = await onceAwake(() =>
      this.#opening.read(
        input.resource,
        { userId: actor.userId, threadId: input.threadId },
        {
          maxBytes: transcriptFileContentMaxBytes,
          full: true,
          ...(input.range ? { range: input.range } : {}),
        },
        signal,
      ),
    );
    if (result.metadata.truncated) throw fileUnavailable();
    return TranscriptFileContentSchema.parse({
      bytes: result.bytes,
      metadata: { ...result.metadata, sizeBytes: result.bytes.byteLength, truncated: false },
    });
  }
}
export function createTranscriptFileHandlers(files: TranscriptFiles | undefined) {
  return {
    "file.open": async (input: TranscriptFileOpenInput, context: HostApiServerContext) => {
      const s = requireSession(context);
      if (!files) throw fileUnavailable();
      return rpcSuccess(
        await files.open(input, { userId: s.user.id, sessionId: s.id }, context.signal),
      );
    },
    "file.search": async (input: FileSearchInput, context: HostApiServerContext) => {
      const s = requireSession(context);
      if (!files) throw fileUnavailable();
      return rpcSuccess(
        await files.search(input, { userId: s.user.id, sessionId: s.id }, context.signal),
      );
    },
    "file.put": async (input: FilePutInput, context: HostApiServerContext) => {
      const s = requireSession(context);
      if (!files || !context.binaryBody) throw fileUnavailable();
      const pieces: Uint8Array[] = [];
      for await (const bytes of context.binaryBody) pieces.push(bytes);
      const bytes = Buffer.concat(pieces);
      if (bytes.byteLength > filePieceMaxBytes)
        throw new OpensteerError({ code: "bad_request", message: "This piece is too large." });
      return rpcSuccess(
        await files.put(input, bytes, { userId: s.user.id, sessionId: s.id }, context.signal),
      );
    },
    "file.content": async (input: TranscriptFileContentInput, context: HostApiServerContext) => {
      const s = requireSession(context);
      if (!files) throw fileUnavailable();
      return rpcSuccess(
        await files.content(input, { userId: s.user.id, sessionId: s.id }, context.signal),
      );
    },
  };
}
export function createTranscriptFileServices({
  wake,
  ...options
}: ConstructorParameters<typeof AssetService>[0] & {
  /** Waits for a sleeping computer; false where it is awake or does not come. */
  readonly wake?: (runnerId: RunnerId, signal: AbortSignal, reply: boolean) => Promise<boolean>;
}) {
  const { access } = options;
  const assets = new AssetService(options);
  // Opening a file starts the computer it is on. Showing the transcript around it does not.
  const { home } = access.options;
  const { transport } = home.options;
  const opened =
    wake &&
    new AgentHomeFiles({
      ...home.options,
      transport: {
        ...transport,
        requestHomeFile: async (runnerId, request, signal, ...rest) => {
          if (await wake(runnerId, signal, request.type === "host.home-files.reply"))
            throw new ComputerWoke();
          return transport.requestHomeFile(runnerId, request, signal, ...rest);
        },
      },
    });
  const files = new TranscriptFiles(
    access,
    assets,
    opened && new TranscriptFileAccess({ ...access.options, home: opened }),
  );
  return {
    access,
    assets,
    files,
    close: () => {
      access.close();
      home.close();
      opened?.close();
    },
  };
}
