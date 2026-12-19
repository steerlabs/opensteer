import { isRecord } from "@opensteer/shared/isRecord";
import { request, type IncomingMessage } from "node:http";
import {
  OpencodeHttpError,
  OpencodeProtocolError,
  OpencodeTransportError,
  redactOpencode,
} from "./failures.js";

export const opencodeHeaderTimeoutMs = 10_000;
const maxHttpErrorBodyChars = 1_024;

export function opencodeBasicToken(password: string): string {
  return Buffer.from(`opencode:${password}`, "utf8").toString("base64");
}

export interface OpencodeHttpOptions {
  readonly baseUrl: URL;
  readonly password: string;
  readonly signal?: AbortSignal | undefined;
  readonly secrets?: readonly string[] | undefined;
}

export function mediaType(response: IncomingMessage): string | undefined {
  return response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
}

function summarizeErrorBody(
  raw: string,
  tag: string | undefined,
  parsed: unknown,
  secrets: readonly string[],
): string | undefined {
  let detail: string | undefined;
  if (isRecord(parsed)) {
    const candidates = [parsed.message, parsed.detail, parsed.error];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        detail = candidate.trim();
        break;
      }
      if (
        isRecord(candidate) &&
        typeof candidate.message === "string" &&
        candidate.message.trim()
      ) {
        detail = candidate.message.trim();
        break;
      }
    }
    if (detail === undefined) {
      const remainingKeys = Object.keys(parsed).filter((key) => key !== "_tag");
      if (remainingKeys.length > 0) {
        detail = raw.trim();
      }
    }
  } else {
    const trimmed = raw.trim();
    if (trimmed.length > 0) detail = trimmed;
  }
  if (!detail) return undefined;
  if (tag && detail === tag) return undefined;
  const redacted = redactOpencode(detail.replace(/\s+/gu, " ").trim(), secrets);
  if (!redacted) return undefined;
  return redacted.length > maxHttpErrorBodyChars
    ? `${redacted.slice(0, maxHttpErrorBodyChars)}…`
    : redacted;
}

export function httpError(
  status: number,
  chunks: Buffer[],
  secrets: readonly string[] = [],
): OpencodeHttpError {
  const raw = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
  let tag: string | undefined;
  let parsed: unknown;
  if (raw.trim().length > 0) {
    try {
      parsed = JSON.parse(raw) as unknown;
      if (
        isRecord(parsed) &&
        typeof parsed._tag === "string" &&
        /^[\w.:-]{1,128}$/u.test(parsed._tag)
      ) {
        tag = parsed._tag;
      }
    } catch {
      // Plain text or truncated error body; retain redacted text below.
    }
  }
  const body = summarizeErrorBody(raw, tag, parsed, secrets);
  return new OpencodeHttpError(status, tag, body);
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
  const secrets = [
    ...(connection.secrets ?? []),
    connection.password,
    opencodeBasicToken(connection.password),
  ];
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
              : httpError(status, chunks, secrets),
          );
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (settled) return;
        if (!success) {
          fail(httpError(status, chunks, secrets));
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
