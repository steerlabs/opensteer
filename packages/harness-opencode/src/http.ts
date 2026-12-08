import { request, type IncomingMessage } from "node:http";
import { OpencodeHttpError, OpencodeProtocolError, OpencodeTransportError } from "./failures.js";

export const opencodeHeaderTimeoutMs = 10_000;

export function opencodeBasicToken(password: string): string {
  return Buffer.from(`opencode:${password}`, "utf8").toString("base64");
}

export interface OpencodeHttpOptions {
  readonly baseUrl: URL;
  readonly password: string;
  readonly signal?: AbortSignal | undefined;
}

export function mediaType(response: IncomingMessage): string | undefined {
  return response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
}

export function httpError(status: number, chunks: Buffer[]): OpencodeHttpError {
  let tag: string | undefined;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { _tag?: unknown };
    if (typeof parsed?._tag === "string" && /^[\w.:-]{1,128}$/u.test(parsed._tag))
      tag = parsed._tag;
  } catch {
    // Error text can contain credentials. Only the structured tag is retained.
  }
  return new OpencodeHttpError(status, tag);
}

export function requestJson(
  connection: OpencodeHttpOptions,
  method: string,
  path: string,
  options: {
    readonly body?: unknown;
    readonly timeoutMs?: number | undefined;
    readonly headerTimeoutMs?: number | undefined;
    readonly maxBytes?: number | undefined;
  } = {},
): Promise<unknown> {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const signal = connection.signal;
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const req = request(new URL(path, connection.baseUrl), {
      agent: false,
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${opencodeBasicToken(connection.password)}`,
        ...(body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            }),
      },
    });
    let settled = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(deadline);
      clearTimeout(headers);
      signal?.removeEventListener("abort", abort);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      cleanup();
      req.destroy();
      reject(error);
    };
    const abort = () => fail(signal?.reason);
    const timeout = (ms: number) =>
      new OpencodeTransportError(`OpenCode ${method} request timed out after ${ms}ms`);
    const headerMs = Math.min(options.headerTimeoutMs ?? opencodeHeaderTimeoutMs, timeoutMs);
    const headers = setTimeout(() => fail(timeout(headerMs)), headerMs);
    const deadline = setTimeout(() => fail(timeout(timeoutMs)), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });

    req.on("error", (cause) =>
      fail(new OpencodeTransportError(`OpenCode ${method} request failed`, { cause })),
    );
    req.on("response", (response) => {
      clearTimeout(headers);
      const status = response.statusCode ?? 0;
      const success = status >= 200 && status < 300;
      const type = mediaType(response);
      const json = type === "application/json" || type?.endsWith("+json");
      if (success && status !== 204 && !json) {
        fail(
          new OpencodeProtocolError(
            `OpenCode returned ${type ?? "no content type"} instead of JSON`,
          ),
        );
        return;
      }
      const chunks: Buffer[] = [];
      const limit = success ? (options.maxBytes ?? 32 * 1024 * 1024) : 64 * 1024;
      let bytes = 0;
      response.on("error", (cause) =>
        fail(new OpencodeTransportError("OpenCode response failed", { cause })),
      );
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) {
          fail(
            success
              ? new OpencodeProtocolError("OpenCode response exceeded the size limit")
              : httpError(status, []),
          );
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (settled) return;
        if (!success) {
          fail(httpError(status, json ? chunks : []));
          return;
        }
        try {
          const value: unknown =
            status === 204 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
          cleanup();
          resolve(value);
        } catch {
          fail(new OpencodeProtocolError("OpenCode returned invalid JSON"));
        }
      });
    });
    req.end(body);
  });
}
