import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { app, net, session as electronSession, type Session } from "electron";
import type { AppUpdater } from "electron-updater";
import { DifferentialDownloader } from "electron-updater/out/differentialDownloader/DifferentialDownloader.js";
import {
  OperationKind,
  type Operation,
} from "electron-updater/out/differentialDownloader/downloadPlanBuilder.js";
import { NET_SESSION_NAME, getNetSession } from "electron-updater/out/electronHttpExecutor.js";
import type { ShutdownLog } from "./desktop-shutdown.js";
import {
  UpdateChecksumError,
  UpdateConnectionLostError,
  UpdateServerRefusedError,
  discardPartialUpdate,
  fetchUpdateMap,
  transferUpdate,
  type UpdateConnection,
  type UpdateTransferOptions,
  type UpdateTransferProgress,
  type UpdateTransferTuning,
} from "./update-transfer.js";

/**
 * What browsers open to one HTTP/1.1 host. Chromium puts every request of a session on one HTTP/2
 * connection, where a lost packet holds back all of them: with 1% of packets lost each way, a
 * 56 MB update took 38 seconds over six connections and four minutes over one.
 */
const updateConnections = 6;

type RequestHeaders = Readonly<Record<string, number | string | readonly string[] | undefined>>;

/** electron-updater makes one for each attempt at an update. */
interface CancellationToken {
  readonly cancelled: boolean;
  onCancel(handler: () => void): void;
  removeListener(event: "cancel", handler: () => void): unknown;
  createPromise<T>(run: () => void): Promise<T>;
}

/** The parts of electron-updater 6.8 this replaces, as its own code calls them. */
interface DifferentialDownloaderInternals {
  readonly blockAwareFileInfo: { readonly size: number; readonly sha512: string };
  readonly fileMetadataBuffer: Buffer | null;
  readonly options: {
    readonly newUrl: URL;
    readonly oldFile: string;
    readonly newFile: string;
    readonly requestHeaders: RequestHeaders | null;
    readonly cancellationToken: CancellationToken;
    onProgress?(progress: UpdateTransferProgress): void;
  };
  doDownloadFile(operations: readonly Operation[]): Promise<void>;
  /** Fetches the map embedded at the end of an AppImage. */
  readRemoteBytes(start: number, endInclusive: number): Promise<Buffer>;
}

interface RequestOptions {
  readonly headers?: RequestHeaders | null;
  readonly cancellationToken: CancellationToken;
}

interface AppUpdaterInternals {
  readonly httpExecutor: {
    download(
      url: URL,
      destination: string,
      options: RequestOptions & {
        readonly sha512?: string | null;
        onProgress?(progress: UpdateTransferProgress): void;
      },
    ): Promise<string>;
    /** Fetches the small maps that say which ranges changed. */
    downloadToBuffer(url: URL, options: RequestOptions): Promise<Buffer>;
  };
  readonly updateInfoAndProvider: {
    readonly info: {
      readonly files?: readonly { readonly sha512?: string; readonly size?: number }[];
    };
  } | null;
}

/**
 * Replaces how electron-updater moves an update's bytes; what to download, the final checksum and
 * the install stay its own. On every platform it fetches the changed ranges one round trip at a
 * time, pausing a second after each hundred, and when one request fails it starts the whole
 * archive over. This fetches them side by side and continues after a dropped connection.
 */
export function installUpdateTransfer(
  updater: AppUpdater,
  options: {
    readonly log: ShutdownLog;
    readonly connections?: (
      headers: RequestHeaders | null | undefined,
    ) => readonly UpdateConnection[];
    readonly tuning?: Partial<UpdateTransferTuning>;
  },
): void {
  const { log, connections = electronUpdateConnections, tuning } = options;
  const internals = updater as unknown as AppUpdaterInternals;
  const executor = internals.httpExecutor;
  const downloader = DifferentialDownloader.prototype as unknown as DifferentialDownloaderInternals;
  const partialFileFor = partialFiles(app.getPath("userData"));
  /** Attempts that lost the network while fetching what changed. */
  const lost = new WeakMap<CancellationToken, UpdateConnectionLostError>();
  /** Attempts in a row that lost it with next to nothing moved. */
  let fruitless = 0;

  /** Stops `work` with its attempt, and remembers whether the attempt lost the network. */
  const during = async <T>(
    token: CancellationToken,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const stop = new AbortController();
    const cancel = () => stop.abort(new Error("The update download was cancelled."));
    token.onCancel(cancel);
    try {
      return await work(stop.signal);
    } catch (error) {
      // Its own cancellation error, which electron-updater tells apart from a failure.
      if (token.cancelled) await token.createPromise(() => undefined);
      if (error instanceof UpdateConnectionLostError) lost.set(token, error);
      throw error;
    } finally {
      token.removeListener("cancel", cancel);
    }
  };

  const transfer = (
    kind: "changes" | "full",
    { headers, cancellationToken }: RequestOptions,
    update: Omit<UpdateTransferOptions, "partialFile" | "connections" | "signal" | "tuning">,
  ) =>
    during(cancellationToken, async (signal) => {
      const startedAt = performance.now();
      const { receivedBytes, resumedBytes } = await transferUpdate({
        ...update,
        partialFile: partialFileFor(update.newFile),
        connections: connections(headers),
        signal,
        tuning,
      });
      fruitless = 0;
      log("desktop.update.transferred", {
        kind,
        receivedBytes,
        resumedBytes,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    });

  // electron-updater asks once for the small map that saves the whole archive; these insist.
  executor.downloadToBuffer = (url, { headers, cancellationToken }) =>
    during(cancellationToken, (signal) =>
      fetchUpdateMap({ url: url.href, connections: connections(headers), signal, tuning }),
    );
  downloader.readRemoteBytes = function (start, endInclusive) {
    const { newUrl, requestHeaders, cancellationToken } = this.options;
    return during(cancellationToken, (signal) =>
      fetchUpdateMap({
        url: newUrl.href,
        range: { start, end: endInclusive + 1 },
        connections: connections(requestHeaders),
        signal,
        tuning,
      }),
    );
  };

  downloader.doDownloadFile = function (operations) {
    const { newUrl, oldFile, newFile, requestHeaders, cancellationToken } = this.options;
    const { size, sha512 } = this.blockAwareFileInfo;
    return transfer(
      "changes",
      { headers: requestHeaders, cancellationToken },
      {
        url: newUrl.href,
        parts: operations.map(({ kind, start, end }) => ({
          from: kind === OperationKind.COPY ? "old" : "server",
          start,
          end,
        })),
        size,
        sha512,
        oldFile,
        newFile,
        ...(this.fileMetadataBuffer ? { tail: this.fileMetadataBuffer } : {}),
        onProgress: (progress) => this.options.onProgress?.(progress),
      },
    );
  };

  /** Whether electron-updater's own download of the whole archive is worth trying. */
  const plainMayWork = (error: unknown, changes: boolean): boolean => {
    // A proxy or mirror without range requests, or with wrong ones, still has the whole file.
    if (error instanceof UpdateServerRefusedError || error instanceof UpdateChecksumError)
      return true;
    if (!(error instanceof UpdateConnectionLostError)) return false;
    // Some networks refuse range requests, or a map, in ways that look like no network at all. A
    // second attempt in a row that gets nowhere goes the plain way, so no copy is stuck for good;
    // so does the first of a whole archive, unless there is a good part of it to continue.
    fruitless = error.progressed ? 0 : fruitless + 1;
    return fruitless > 1 || (!changes && !error.resumable);
  };

  const downloadWhole = executor.download.bind(executor);
  executor.download = async (url, destination, request) => {
    const { sha512, cancellationToken: token } = request;
    if (token.cancelled) await token.createPromise(() => undefined);
    // electron-updater answers any failed differential download with a full one. Without a network
    // that turns an update that was nearly there into ten times the bytes: fail, and let the next
    // attempt continue the small one.
    const lostChanges = lost.get(token);
    const size = internals.updateInfoAndProvider?.info.files?.find(
      (file) => file.sha512 === sha512,
    )?.size;
    try {
      if (lostChanges) throw lostChanges;
      if (sha512 && size) {
        await transfer("full", request, {
          url: url.href,
          parts: [{ from: "server", start: 0, end: size }],
          size,
          sha512,
          newFile: destination,
          onProgress: (progress) => request.onProgress?.(progress),
        });
        return destination;
      }
    } catch (error) {
      lost.delete(token);
      if (!plainMayWork(error, lostChanges !== undefined)) throw error;
    }
    const startedAt = performance.now();
    const partialFile = partialFileFor(destination);
    const plain = () => downloadWhole(url, destination, request);
    await plain().catch(async (error: unknown) => {
      const full = (error as NodeJS.ErrnoException).code === "ENOSPC";
      if (!full || !existsSync(partialFile)) throw error;
      // What the ranges left there may be the space this lacks.
      await discardPartialUpdate(partialFile);
      await plain();
    });
    fruitless = 0;
    await discardPartialUpdate(partialFile).catch(() => undefined);
    log("desktop.update.transferred", {
      kind: "plain",
      elapsedMs: Math.round(performance.now() - startedAt),
    });
    return destination;
  };
}

/**
 * Where an unfinished download waits: beside the folder electron-updater empties after a failure.
 * Copies of the app with other profiles share that cache, and could swap one's archive after its
 * checksum was read; a profile has one copy running, so each has a file of its own.
 */
function partialFiles(profile: string): (newFile: string) => string {
  const owner = createHash("sha256").update(profile).digest("hex").slice(0, 16);
  return (newFile) => path.join(path.dirname(path.dirname(newFile)), `.opensteer-partial-${owner}`);
}

/**
 * electron-updater's own session and siblings like it: in memory, with the system's proxy and
 * certificates, and apart from the app window's. A session shares no connection with another.
 */
export function electronUpdateConnections(
  headers?: RequestHeaders | null,
): readonly UpdateConnection[] {
  return Array.from({ length: updateConnections }, (_, index) =>
    electronUpdateConnection(
      index === 0
        ? getNetSession()
        : electronSession.fromPartition(`${NET_SESSION_NAME}-${index}`, { cache: false }),
      headers ?? {},
    ),
  );
}

function electronUpdateConnection(session: Session, headers: RequestHeaders): UpdateConnection {
  return {
    open: ({ url, range, signal }) =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted();
        let location = url;
        const request = net.request({ url, session, redirect: "manual" });
        // Chromium's own user agent would name this computer's system and Electron version.
        const sent = { "cache-control": "no-cache", "user-agent": "opensteer-updater", ...headers };
        for (const [name, value] of Object.entries(sent))
          if (value !== undefined) request.setHeader(name, String(value));
        if (range) request.setHeader("range", `bytes=${range.start}-${range.end - 1}`);
        let body: NodeJS.ReadableStream & { destroy(error?: Error): void };
        const abort = () => {
          const reason =
            signal.reason instanceof Error ? signal.reason : new Error("The request was stopped.");
          reject(reason);
          request.abort();
          body?.destroy(reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        request.on("redirect", (_status, _method, next) => {
          location = next;
          request.followRedirect();
        });
        request.on("error", reject);
        request.on("response", (response) => {
          // Electron types its response as an emitter; it is a Node readable stream.
          body = response as unknown as typeof body;
          body.on("error", () => undefined);
          resolve({
            status: response.statusCode,
            header: (name) => {
              const value = response.headers[name];
              return Array.isArray(value) ? value[0] : value;
            },
            url: location,
            body: body as unknown as AsyncIterable<Uint8Array>,
          });
        });
        request.end();
      }),
    reset: () => void session.closeAllConnections().catch(() => undefined),
  };
}
