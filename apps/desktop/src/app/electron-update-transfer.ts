import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { net, session as electronSession, type Session } from "electron";
import type { AppUpdater } from "electron-updater";
import { DifferentialDownloader } from "electron-updater/out/differentialDownloader/DifferentialDownloader.js";
import {
  OperationKind,
  type Operation,
} from "electron-updater/out/differentialDownloader/downloadPlanBuilder.js";
import { NET_SESSION_NAME, getNetSession } from "electron-updater/out/electronHttpExecutor.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { ShutdownLog } from "./desktop-shutdown.js";
import {
  UpdateConnectionLostError,
  UpdateServerRefusedError,
  discardPartialUpdate,
  transferUpdate,
  updateTransferTuning,
  type UpdateConnection,
  type UpdatePart,
  type UpdateTransferProgress,
  type UpdateTransferTuning,
} from "./update-transfer.js";

/**
 * What browsers open to one HTTP/1.1 host. Chromium puts every request of a session on one HTTP/2
 * connection, where a lost packet holds back all of them: on lossy Wi-Fi, six connections move an
 * update about six times as fast as one.
 */
const updateConnections = 6;

/** Tries at a map, over about 15 seconds: far cheaper than the whole archive it saves. */
const mapAttempts = 6;
/** Chromium reports most dead connections far sooner. */
const mapTimeoutMs = 60_000;

type RequestHeaders = Readonly<Record<string, number | string | readonly string[] | undefined>>;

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

const downloader = DifferentialDownloader.prototype as unknown as DifferentialDownloaderInternals;
const readRemoteBytes = downloader.readRemoteBytes;

interface FullDownloadOptions {
  readonly headers?: RequestHeaders | null;
  readonly sha512?: string | null;
  readonly cancellationToken: CancellationToken;
  onProgress?(progress: UpdateTransferProgress): void;
}

interface AppUpdaterInternals {
  readonly httpExecutor: {
    download(url: URL, destination: string, options: FullDownloadOptions): Promise<string>;
    /** Fetches the small maps that say which ranges changed. */
    downloadToBuffer(
      url: URL,
      options: { readonly cancellationToken: CancellationToken },
    ): Promise<Buffer>;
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
    readonly connections?: () => readonly UpdateConnection[];
    readonly tuning?: Partial<UpdateTransferTuning>;
  },
): void {
  const internals = updater as unknown as AppUpdaterInternals;
  const connect = options.connections ?? electronUpdateConnections;
  /** Why the changed ranges of the update being downloaded could not be fetched: no network. */
  let lost: UpdateConnectionLostError | null = null;
  let lostBefore = false;
  /**
   * Some networks refuse range requests, or a map, in ways that look like no network at all. A
   * second download in a row that gets nothing goes the plain way, so no copy is stuck for good.
   */
  const rangesSeemBlocked = (error: UpdateConnectionLostError) => {
    const again = lostBefore;
    lostBefore = true;
    return again && error.receivedBytes === 0;
  };

  /** electron-updater asks once for the small map that saves the whole archive; this insists. */
  const fetchMap = async (
    fetch: () => Promise<Buffer>,
    token: CancellationToken,
  ): Promise<Buffer> => {
    lost = null;
    const { retryBaseMs } = { ...updateTransferTuning, ...options.tuning };
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await withTimeout(fetch(), mapTimeoutMs, {
          timeoutError: () => new Error("net::ERR_TIMED_OUT"),
        });
      } catch (error) {
        // Any other failure, such as a release without a map, needs the whole archive.
        if (token.cancelled || !isNetworkFailure(error)) throw error;
        if (attempt === mapAttempts) throw (lost = new UpdateConnectionLostError(error));
        await delay(retryBaseMs * 2 ** attempt);
      }
    }
  };

  const transfer = async (input: {
    readonly kind: "changes" | "full";
    readonly url: URL;
    readonly parts: readonly UpdatePart[];
    readonly size: number;
    readonly sha512: string;
    readonly oldFile?: string;
    readonly newFile: string;
    readonly tail?: Uint8Array;
    readonly headers: RequestHeaders | null | undefined;
    readonly token: CancellationToken;
    readonly onProgress?: (progress: UpdateTransferProgress) => void;
  }) => {
    const { kind, url, headers, token, ...rest } = input;
    const stop = new AbortController();
    const cancel = () => stop.abort(new Error("The update download was cancelled."));
    token.onCancel(cancel);
    const startedAt = performance.now();
    try {
      const { receivedBytes, resumedBytes } = await transferUpdate({
        ...rest,
        url: url.href,
        connections: connect().map((connection) => withHeaders(connection, headers)),
        partialFile: partialFileFor(rest.newFile),
        signal: stop.signal,
        ...(options.tuning ? { tuning: options.tuning } : {}),
      });
      lostBefore = false;
      options.log("desktop.update.transferred", {
        kind,
        receivedBytes,
        resumedBytes,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      // Its own cancellation error, which electron-updater tells apart from a failure.
      if (token.cancelled) await token.createPromise(() => undefined);
      throw error;
    } finally {
      token.removeListener("cancel", cancel);
    }
  };

  downloader.doDownloadFile = async function (operations) {
    const { newUrl, oldFile, newFile, requestHeaders, cancellationToken } = this.options;
    const { size, sha512 } = this.blockAwareFileInfo;
    lost = null;
    try {
      await transfer({
        kind: "changes",
        url: newUrl,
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
        headers: requestHeaders,
        token: cancellationToken,
        onProgress: (progress) => this.options.onProgress?.(progress),
      });
    } catch (error) {
      if (error instanceof UpdateConnectionLostError) lost = error;
      throw error;
    }
  };

  const executor = internals.httpExecutor;
  const downloadMap = executor.downloadToBuffer.bind(executor);
  executor.downloadToBuffer = (url, request) =>
    fetchMap(() => downloadMap(url, request), request.cancellationToken);
  downloader.readRemoteBytes = function (start, endInclusive) {
    return fetchMap(
      () => readRemoteBytes.call(this, start, endInclusive),
      this.options.cancellationToken,
    );
  };
  const downloadWhole = executor.download.bind(executor);
  executor.download = async (url, destination, request) => {
    const { sha512, headers, cancellationToken: token } = request;
    if (token.cancelled) await token.createPromise(() => undefined);
    const whole = async () => {
      const file = await downloadWhole(url, destination, request);
      lostBefore = false;
      await discardPartialUpdate(partialFileFor(destination)).catch(() => undefined);
      return file;
    };
    // electron-updater answers any failed differential download with a full one. Without a network
    // that turns an update that was nearly there into ten times the bytes: fail, and let the next
    // attempt continue the small one.
    const lostChanges = lost;
    lost = null;
    if (lostChanges) {
      if (rangesSeemBlocked(lostChanges)) return whole();
      throw lostChanges;
    }
    const size = internals.updateInfoAndProvider?.info.files?.find(
      (file) => file.sha512 === sha512,
    )?.size;
    if (!sha512 || !size) return whole();
    try {
      await transfer({
        kind: "full",
        url,
        parts: [{ from: "server", start: 0, end: size }],
        size,
        sha512,
        newFile: destination,
        headers,
        token,
        onProgress: (progress) => request.onProgress?.(progress),
      });
      return destination;
    } catch (error) {
      // A proxy or mirror without range requests still serves the whole file.
      if (error instanceof UpdateServerRefusedError) return whole();
      if (error instanceof UpdateConnectionLostError)
        if (rangesSeemBlocked(error) || error.heldBytes === 0) return whole();
      throw error;
    }
  };
}

/** Beside the folder electron-updater empties after a failed download. */
function partialFileFor(newFile: string): string {
  return path.join(path.dirname(path.dirname(newFile)), ".opensteer-partial");
}

/** electron-updater names a refused request's status in its message or, for a range, a field. */
function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { statusCode } = error as { readonly statusCode?: number };
  const status = statusCode ?? Number(/", status (\d{3}):/u.exec(error.message)?.[1] ?? 0);
  if (status > 0) return status === 408 || status === 429 || status >= 500;
  return /\bnet::ERR_|aborted by the server|^Received data length/u.test(error.message);
}

function withHeaders(
  connection: UpdateConnection,
  headers: RequestHeaders | null | undefined,
): UpdateConnection {
  if (!headers) return connection;
  return {
    open: (request) => connection.open({ ...request, headers }),
    reset: () => connection.reset(),
  };
}

/**
 * electron-updater's own session and siblings like it: in memory, with the system's proxy and
 * certificates, and apart from the app window's. A session shares no connection with another.
 */
export function electronUpdateConnections(count = updateConnections): readonly UpdateConnection[] {
  return Array.from({ length: count }, (_, index) =>
    electronUpdateConnection(
      index === 0
        ? getNetSession()
        : electronSession.fromPartition(`${NET_SESSION_NAME}-${index}`, { cache: false }),
    ),
  );
}

function electronUpdateConnection(session: Session): UpdateConnection {
  return {
    open: ({ url, start, end, headers, signal }) =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted();
        let location = url;
        const request = net.request({ url, session, redirect: "manual" });
        // What electron-updater sends with its own requests.
        request.setHeader("accept", "*/*");
        request.setHeader("cache-control", "no-cache");
        request.setHeader("user-agent", "electron-builder");
        for (const [name, value] of Object.entries(headers ?? {}))
          if (value !== undefined) request.setHeader(name, String(value));
        request.setHeader("range", `bytes=${start}-${end - 1}`);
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
