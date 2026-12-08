import { request } from "node:http";
import {
  OpencodeHttpError,
  OpencodeProtocolError,
  OpencodeStreamClosedError,
  OpencodeStreamOpenTimeoutError,
  OpencodeStreamSilentError,
  OpencodeTransportError,
} from "./failures.js";
import {
  httpError,
  mediaType,
  opencodeBasicToken,
  opencodeHeaderTimeoutMs,
  type OpencodeHttpOptions,
} from "./http.js";

const defaultMaxBytes = 16 * 1024 * 1024;

export class OpencodeSseParser {
  readonly #parts: Buffer[] = [];
  readonly #data: string[] = [];
  #lineBytes = 0;
  #eventBytes = 0;
  #skipLeadingLf = false;

  private readonly onLine: (data: string) => void;
  private readonly maxLineBytes: number;

  constructor(onLine: (data: string) => void, maxLineBytes = defaultMaxBytes) {
    this.onLine = onLine;
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    let offset = this.#skipLeadingLf && chunk[0] === 10 ? 1 : 0;
    this.#skipLeadingLf = false;
    while (offset < chunk.length) {
      let end = offset;
      while (end < chunk.length && chunk[end] !== 10 && chunk[end] !== 13) end++;
      const segment = chunk.subarray(offset, end);
      this.#lineBytes += segment.length;
      if (this.#lineBytes > this.maxLineBytes) {
        throw new OpencodeProtocolError("OpenCode event stream line exceeded the size limit");
      }
      if (end === chunk.length) {
        this.#parts.push(segment);
        return;
      }
      const line = this.#parts.length
        ? Buffer.concat([...this.#parts, segment], this.#lineBytes)
        : segment;
      this.#parts.length = 0;
      this.#lineBytes = 0;
      this.#consume(line);
      offset = end + 1;
      if (chunk[end] === 13) {
        if (offset === chunk.length) this.#skipLeadingLf = true;
        else if (chunk[offset] === 10) offset++;
      }
    }
  }

  #consume(line: Buffer): void {
    if (!line.length) {
      if (this.#data.length) {
        const data = this.#data.join("\n");
        this.#data.length = 0;
        this.#eventBytes = 0;
        this.onLine(data);
      }
      return;
    }
    if (line[0] !== 100) return; // Only the data field is used.
    const field = line.toString("utf8");
    if (field !== "data" && !field.startsWith("data:")) return;
    this.#eventBytes += line.length;
    if (this.#eventBytes > Math.max(defaultMaxBytes, this.maxLineBytes)) {
      throw new OpencodeProtocolError("OpenCode event stream frame exceeded the size limit");
    }
    this.#data.push(field.slice(field[5] === " " ? 6 : 5));
  }
}

export interface OpencodeStreamOptions extends OpencodeHttpOptions {
  readonly signal: AbortSignal;
  readonly types?: readonly string[];
  readonly headerTimeoutMs?: number | undefined;
  readonly silenceTimeoutMs?: number | undefined;
  readonly maxLineBytes?: number | undefined;
  readonly onLine: (data: string) => void;
}

export function openEventStream(options: OpencodeStreamOptions): Promise<never> {
  const url = new URL("/api/event", options.baseUrl);
  for (const type of options.types ?? []) url.searchParams.append("types", type);
  const { signal } = options;
  const silenceMs = options.silenceTimeoutMs ?? 45_000;
  const openMs = options.headerTimeoutMs ?? opencodeHeaderTimeoutMs;
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    let silence: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const req = request(url, {
      agent: false,
      headers: {
        Accept: "text/event-stream",
        Authorization: `Basic ${opencodeBasicToken(options.password)}`,
      },
    });
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(headers);
      clearTimeout(silence);
      signal.removeEventListener("abort", abort);
      req.destroy();
      reject(error);
    };
    const headers = setTimeout(
      () =>
        fail(
          new OpencodeStreamOpenTimeoutError(
            `OpenCode event stream did not open within ${openMs}ms`,
          ),
        ),
      openMs,
    );
    const abort = () => fail(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const transportError = (cause: Error) =>
      fail(new OpencodeTransportError("OpenCode event stream transport failed", { cause }));
    req.on("error", transportError);
    req.on("response", (response) => {
      clearTimeout(headers);
      response.on("error", transportError);
      if (response.statusCode !== 200) {
        const status = response.statusCode ?? 0;
        if (status < 500 && mediaType(response) === "application/json") {
          let bytes = 0;
          const chunks: Buffer[] = [];
          silence = setTimeout(() => fail(new OpencodeHttpError(status)), openMs);
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 64 * 1024) fail(new OpencodeHttpError(status));
            else chunks.push(chunk);
          });
          response.on("end", () => fail(httpError(status, chunks)));
        } else fail(new OpencodeHttpError(status));
        return;
      }
      if (mediaType(response) !== "text/event-stream") {
        fail(
          new OpencodeProtocolError(
            `OpenCode event route returned ${mediaType(response) ?? "no content type"}`,
          ),
        );
        return;
      }
      const parser = new OpencodeSseParser(options.onLine, options.maxLineBytes);
      silence = setTimeout(() => fail(new OpencodeStreamSilentError(silenceMs)), silenceMs);
      response.on("data", (chunk: Buffer) => {
        silence?.refresh();
        try {
          parser.push(chunk);
        } catch (error) {
          fail(error);
        }
      });
      response.on("end", () =>
        fail(new OpencodeStreamClosedError("OpenCode closed its event stream")),
      );
    });
    req.end();
  });
}
