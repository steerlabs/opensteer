import { ThreadIdSchema } from "@opensteer/core";
import {
  FileSourceSchema,
  FileResourceSchema,
  filePieceMaxBytes,
  transcriptFileContentMaxBytes,
  TranscriptFileOpenSchema,
  TranscriptFileContentSchema,
  type FileSource,
  type FileRange,
  type FileResource,
  type TranscriptFileOpen,
  type TranscriptFileContent,
} from "@opensteer/protocol";
import type { ReferenceReadPorts } from "../references/contracts.js";
import type { AssetUrlStore } from "./asset-urls.js";
import type { HostSnapshot } from "./client.js";
import { environmentWakesForTask, wakingWords } from "./thread-placement.js";
import {
  classifyClientFailure,
  clientEndpointUnavailable,
  hostUnanswered,
  isMissingClientResource,
} from "../connections/operation-error.js";

export const fileDeviceUpdateMessage = "Update Opensteer on the device that holds this file.";

export type OpenTranscriptFile = Extract<TranscriptFileOpen, { status: "ok" }>;
export type TranscriptFileState =
  | TranscriptFileOpen
  | { readonly status: "unreachable"; readonly cached: OpenTranscriptFile | null }
  | { readonly status: "failed" | "update-required" };
export type TranscriptFileDownload =
  | ({ readonly status: "ok" } & TranscriptFileContent)
  | { readonly status: "unavailable" | "unreachable" | "failed" | "update-required" };
export type TranscriptFileOriginal =
  | {
      readonly status: "ok";
      readonly name: string;
      readonly mediaType: string;
      readonly bytes: Uint8Array;
    }
  | { readonly status: "unavailable" | "unreachable" | "failed" | "update-required" };
interface Operation<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  users: number;
}
const textCacheLimit = 4 * 1024 * 1024;
/** How long a lost piece of a download waits before each next try: about a minute in all. */
const pieceWaitsMs = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** How long the Home waits for a computer it wakes. One request ends well before that. */
const wakingMs = 3 * 60_000;
function cancelled() {
  const error = new Error("File view ended");
  error.name = "AbortError";
  return error;
}

export interface TranscriptFileImages {
  readonly store: Pick<AssetUrlStore, "seed">;
  readonly deploymentId: () => string | null;
}

/** What to say of a task's computer while it sleeps or wakes: opening a file there starts it. */
export function sleepingFileComputer(
  { environments, threads }: Pick<HostSnapshot, "environments" | "threads">,
  threadId: string | null,
): string | null {
  const thread = threads.find(({ id }) => id === threadId);
  const environment = environments.find(({ id }) => id === thread?.environmentId);
  return environment && environmentWakesForTask(environment) ? wakingWords(environment) : null;
}

export class TranscriptFileController {
  readonly #ports: Pick<ReferenceReadPorts, "openFile" | "readFile">;
  readonly #opens = new Map<string, Operation<TranscriptFileState>>();
  readonly #downloads = new Map<string, Operation<TranscriptFileDownload>>();
  readonly #cache = new Map<
    string,
    { readonly value: OpenTranscriptFile; readonly bytes: number }
  >();
  readonly #ownerSignal: AbortSignal | undefined;
  readonly #images: TranscriptFileImages | undefined;
  readonly #sleepingComputer: (threadId: string | null) => string | null;
  #bytes = 0;
  #generation = 0;
  #disposed = false;
  constructor(options: {
    readonly rpc: Pick<ReferenceReadPorts, "openFile" | "readFile">;
    readonly ownerSignal?: AbortSignal;
    /** Where an image's preview, minted by the open itself, is kept for the viewer to show. */
    readonly images?: TranscriptFileImages;
    /** `sleepingFileComputer`, of the snapshot as it is now. */
    readonly sleepingComputer?: (threadId: string | null) => string | null;
  }) {
    this.#ports = options.rpc;
    this.#images = options.images;
    this.#sleepingComputer = options.sleepingComputer ?? (() => null);
    this.#ownerSignal = options.ownerSignal;
    if (this.#ownerSignal?.aborted) this.dispose();
    else this.#ownerSignal?.addEventListener("abort", this.#retire, { once: true });
  }
  readonly #retire = () => this.dispose();
  sleepingComputer(threadId: string | null): string | null {
    return this.#sleepingComputer(threadId);
  }
  /** Asks again while the computer wakes: the Home goes on waking it when a request ends. */
  async #onceAwake<T>(
    threadId: string | null,
    signal: AbortSignal,
    read: () => Promise<T>,
  ): Promise<T> {
    const until = Date.now() + wakingMs;
    let sleeping = false;
    for (;;) {
      sleeping ||= this.#sleepingComputer(threadId) !== null;
      try {
        return await read();
      } catch (error) {
        const failure = classifyClientFailure(error);
        const waited = hostUnanswered(failure) && failure.reason.endsWith("timed-out");
        if (!sleeping || !waited || signal.aborted || Date.now() >= until) throw error;
      }
    }
  }
  /** A previous preview for this task, never a resource to download without a fresh open. */
  cachedText(threadId: string | null, source: FileSource): string | undefined {
    const key = JSON.stringify([threadId, FileSourceSchema.parse(source)]);
    const preview = this.#cache.get(key)?.value.preview;
    return preview?.kind === "text" ? preview.text : undefined;
  }
  open(
    threadId: string | null,
    source: FileSource,
    signal?: AbortSignal,
  ): Promise<TranscriptFileState> {
    const input = {
      threadId: threadId === null ? null : ThreadIdSchema.parse(threadId),
      source: FileSourceSchema.parse(source),
    };
    const key = JSON.stringify([input.threadId, input.source]);
    return this.#share(this.#opens, key, signal, async (controller, generation) => {
      try {
        const value = TranscriptFileOpenSchema.parse(
          await this.#onceAwake(input.threadId, controller.signal, () =>
            this.#ports.openFile(input, controller.signal),
          ),
        );
        this.#assertCurrent(controller, generation);
        this.#forget(key);
        const deploymentId = this.#images?.deploymentId();
        if (value.status === "ok" && value.preview.kind === "image" && deploymentId)
          this.#images!.store.seed(
            deploymentId,
            input.threadId,
            input.source,
            "preview",
            value.preview.image,
          );
        if (value.status === "ok" && value.preview.kind === "text") {
          const bytes = new TextEncoder().encode(value.preview.text).byteLength;
          if (bytes <= textCacheLimit) {
            this.#cache.set(key, { value, bytes });
            this.#bytes += bytes;
            while (this.#bytes > textCacheLimit) this.#forget(this.#cache.keys().next().value!);
          }
        }
        return value;
      } catch (error) {
        this.#assertCurrent(controller, generation);
        const failure = classifyClientFailure(error);
        if (failure.reason === "unsupported-runner") return { status: "update-required" };
        if (isMissingClientResource(failure)) {
          this.#forget(key);
          return { status: "unavailable" };
        }
        if (failure.code === "unauthorized" || failure.kind === "cancelled") throw error;
        if (clientEndpointUnavailable(failure)) {
          const cached = this.#cache.get(key);
          if (cached) {
            this.#cache.delete(key);
            this.#cache.set(key, cached);
          }
          return { status: "unreachable", cached: cached?.value ?? null };
        }
        return { status: "failed" };
      }
    });
  }
  download(
    threadId: string | null,
    resource: FileResource,
    signal?: AbortSignal,
    range?: FileRange,
  ): Promise<TranscriptFileDownload> {
    const input = {
      threadId: threadId === null ? null : ThreadIdSchema.parse(threadId),
      resource: FileResourceSchema.parse(resource),
      ...(range ? { range } : {}),
    };
    const key = JSON.stringify([input.threadId, input.resource, range]);
    return this.#share(this.#downloads, key, signal, async (controller, generation) => {
      try {
        const content = TranscriptFileContentSchema.parse(
          await this.#onceAwake(input.threadId, controller.signal, () =>
            this.#ports.readFile(input, controller.signal),
          ),
        );
        this.#assertCurrent(controller, generation);
        return { status: "ok", ...content };
      } catch (error) {
        this.#assertCurrent(controller, generation);
        const failure = classifyClientFailure(error);
        if (failure.reason === "unsupported-runner") return { status: "update-required" };
        if (failure.code === "unauthorized" || failure.kind === "cancelled") throw error;
        if (isMissingClientResource(failure)) {
          for (const [key, cached] of this.#cache)
            if (JSON.stringify(cached.value.resource) === JSON.stringify(input.resource))
              this.#forget(key);
          return { status: "unavailable" };
        }
        return { status: clientEndpointUnavailable(failure) ? "unreachable" : "failed" };
      }
    });
  }
  /** The original of a file of any size, in pieces; one the line lost is asked for again. */
  async whole(
    threadId: string | null,
    file: { readonly resource: FileResource; readonly sizeBytes: number },
    onProgress: (share: number) => void,
    signal?: AbortSignal,
  ): Promise<
    | { readonly status: "ok"; readonly bytes: Blob }
    | Exclude<TranscriptFileDownload, { readonly status: "ok" }>
  > {
    const parts: Blob[] = [];
    const result = await this.writeWhole(
      threadId,
      file,
      (bytes, offset) => {
        // A Blob each, which the browser may keep on disk, not one array of the whole file.
        parts.push(new Blob([bytes as Uint8Array<ArrayBuffer>]));
        if (file.sizeBytes > transcriptFileContentMaxBytes)
          onProgress((offset + bytes.byteLength) / file.sizeBytes);
      },
      signal,
    );
    return result.status === "ok" ? { status: "ok", bytes: new Blob(parts) } : result;
  }
  /** Let the phone write each verified piece to its share cache before requesting the next. */
  async writeWhole(
    threadId: string | null,
    file: { readonly resource: FileResource; readonly sizeBytes: number },
    write: (bytes: Uint8Array, offset: number) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<
    { readonly status: "ok" } | Exclude<TranscriptFileDownload, { readonly status: "ok" }>
  > {
    const { resource, sizeBytes } = file;
    const inPieces = sizeBytes > transcriptFileContentMaxBytes;
    let waits = 0;
    for (let offset = 0; ;) {
      const length = inPieces ? Math.min(filePieceMaxBytes, sizeBytes - offset) : sizeBytes;
      const part = await this.download(
        threadId,
        resource,
        signal,
        inPieces ? { length, offset } : undefined,
      );
      if (part.status === "unreachable" && inPieces && waits < pieceWaitsMs.length) {
        await new Promise((resolve) => setTimeout(resolve, pieceWaitsMs[waits]));
        waits++;
        continue;
      }
      if (part.status !== "ok") return part;
      // An un-ranged read always starts at zero. Never pad a short reply by reading it twice.
      if (part.bytes.byteLength !== length) return { status: "failed" };
      waits = 0;
      await write(part.bytes, offset);
      offset += part.bytes.byteLength;
      if (offset === sizeBytes) return { status: "ok" };
    }
  }
  /** Reads an open file, reopening its source once if the revision moved on. */
  async readCurrent<Result extends { readonly status: TranscriptFileDownload["status"] }>(
    threadId: string | null,
    source: FileSource,
    file: OpenTranscriptFile,
    read: (file: OpenTranscriptFile) => Promise<Result>,
    signal?: AbortSignal,
  ): Promise<{
    readonly file: OpenTranscriptFile;
    readonly refreshed?: TranscriptFileState;
    readonly result: Result | Exclude<TranscriptFileDownload, { readonly status: "ok" }>;
  }> {
    const first = await read(file);
    if (first.status !== "unavailable") return { file, result: first };
    const reopened = await this.open(threadId, source, signal);
    if (reopened.status !== "ok")
      return { file, refreshed: reopened, result: { status: reopened.status } };
    if (JSON.stringify(reopened.resource) === JSON.stringify(file.resource))
      return { file, result: first };
    return { file: reopened, refreshed: reopened, result: await read(reopened) };
  }
  /** A file's original bytes when only its source is known, as a copy or save of it needs. */
  async original(
    threadId: string | null,
    source: FileSource,
    signal?: AbortSignal,
  ): Promise<TranscriptFileOriginal> {
    const opened = await this.open(threadId, source, signal);
    if (opened.status !== "ok") return { status: opened.status };
    const content = await this.download(threadId, opened.resource, signal);
    if (content.status !== "ok") return content;
    return { status: "ok", name: opened.name, mediaType: opened.mediaType, bytes: content.bytes };
  }
  #assertCurrent(controller: AbortController, generation: number) {
    if (this.#disposed || controller.signal.aborted || generation !== this.#generation)
      throw cancelled();
  }
  #share<T>(
    map: Map<string, Operation<T>>,
    key: string,
    signal: AbortSignal | undefined,
    work: (controller: AbortController, generation: number) => Promise<T>,
  ): Promise<T> {
    if (this.#disposed || signal?.aborted) return Promise.reject(cancelled());
    let operation = map.get(key);
    if (!operation) {
      const controller = new AbortController();
      const generation = this.#generation;
      operation = {
        controller,
        users: 0,
        promise: Promise.resolve().then(() => {
          this.#assertCurrent(controller, generation);
          return work(controller, generation);
        }),
      };
      map.set(key, operation);
      const own = operation;
      const finish = () => {
        if (map.get(key) === own) map.delete(key);
      };
      void operation.promise.then(finish, finish);
    }
    const own = operation;
    own.users++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", abort);
        own.controller.signal.removeEventListener("abort", abort);
        if (--own.users === 0) {
          if (map.get(key) === own) map.delete(key);
          own.controller.abort();
        }
        return true;
      };
      const abort = () => {
        if (finish()) reject(cancelled());
      };
      signal?.addEventListener("abort", abort, { once: true });
      own.controller.signal.addEventListener("abort", abort, { once: true });
      void own.promise.then(
        (value) => {
          if (finish()) resolve(value);
        },
        (error: unknown) => {
          if (finish()) reject(error);
        },
      );
    });
  }
  #forget(key: string) {
    const cached = this.#cache.get(key);
    if (cached) this.#bytes -= cached.bytes;
    this.#cache.delete(key);
  }
  reset() {
    this.#generation++;
    for (const operation of [...this.#opens.values(), ...this.#downloads.values()])
      operation.controller.abort();
    this.#opens.clear();
    this.#downloads.clear();
    this.#cache.clear();
    this.#bytes = 0;
  }
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#ownerSignal?.removeEventListener("abort", this.#retire);
    this.reset();
  }
}
