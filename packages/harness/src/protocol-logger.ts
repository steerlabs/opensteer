import { redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { appendFile, lstat, mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

export type ProtocolLogDirection = "in" | "out" | "meta" | "stderr";

export interface ProviderProtocolLogger {
  readonly filePath: string | null;
  logIncoming(event: string, data?: unknown): void;
  logOutgoing(event: string, data?: unknown): void;
  logMeta(event: string, data?: unknown): void;
  logStderr(line: string): void;
  close(): Promise<void>;
}

export interface ProviderProtocolLoggerOptions {
  readonly directory?: string | undefined;
  readonly driver: string;
  readonly sessionKey: string;
  /** Maximum bytes per log file before rotation. Defaults to 2 MiB. */
  readonly maxBytes?: number;
  /** Maximum rotated archive files to retain alongside the active log. Defaults to 2 (3 files total). */
  readonly maxBackups?: number;
  /** Maximum UTF-8 characters serialized for a single entry's `data` field. Defaults to 8 KiB. */
  readonly maxEntryChars?: number;
  /** Additional known secrets to scrub from serialized entries. */
  readonly secrets?: readonly string[];
}

const defaultMaxBytes = 2 * 1_024 * 1_024;
const defaultMaxBackups = 2;
const defaultMaxEntryChars = 8 * 1_024;
const maxQueuedLines = 512;

const sensitiveKeyPattern =
  /(?:api[_-]?key|auth(?:orization)?|bearer|cookie|credential|password|passwd|private[_-]?key|refresh[_-]?token|secret|session[_-]?token|token)/iu;
const secretValuePattern =
  /\b(?:sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,})\b/gu;

export const noopProtocolLogger: ProviderProtocolLogger = {
  filePath: null,
  logIncoming() {},
  logOutgoing() {},
  logMeta() {},
  logStderr() {},
  async close() {},
};

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^[._-]+|[._-]+$/gu, "");
  return cleaned.slice(0, 80) || "session";
}

function redactString(value: string, secrets: readonly string[]): string {
  let result = redactNetworkCredentials(value, secrets);
  result = result.replace(secretValuePattern, "[redacted]");
  return result;
}

function redactValue(
  value: unknown,
  secrets: readonly string[],
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const truncated =
      value.length > 2_048 ? `${value.slice(0, 2_048)}…[${value.length} chars]` : value;
    return redactString(truncated, secrets);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, secrets),
    };
  }
  if (depth >= 6) return "[max-depth]";
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const items = value.slice(0, 64).map((item) => redactValue(item, secrets, depth + 1, seen));
    if (value.length > 64) items.push(`…[${value.length - 64} more]`);
    return items;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, entryValue] of entries.slice(0, 64)) {
      out[key] = sensitiveKeyPattern.test(key)
        ? "[redacted]"
        : redactValue(entryValue, secrets, depth + 1, seen);
    }
    if (entries.length > 64) out.__truncatedKeys = entries.length - 64;
    return out;
  }
  return String(value);
}

function serializeEntry(
  dir: ProtocolLogDirection,
  driver: string,
  sessionKey: string,
  event: string,
  data: unknown,
  maxEntryChars: number,
  secrets: readonly string[],
): string {
  const base: Record<string, unknown> = {
    ts: new Date().toISOString(),
    dir,
    driver,
    session: sessionKey,
    event,
  };
  if (data !== undefined) {
    base.data = redactValue(data, secrets);
  }
  let line: string;
  try {
    line = JSON.stringify(base);
  } catch {
    line = JSON.stringify({
      ts: base.ts,
      dir,
      driver,
      session: sessionKey,
      event,
      data: "[unserializable]",
    });
  }
  if (line.length > maxEntryChars) {
    const summary = redactString(line.slice(0, Math.max(256, maxEntryChars - 128)), secrets);
    line = JSON.stringify({
      ts: base.ts,
      dir,
      driver,
      session: sessionKey,
      event,
      truncated: true,
      preview: summary,
    });
  }
  return `${line}\n`;
}

/** Where a Runner keeps these logs, and nothing else. */
export function protocolLogDirectory(dataDirectory: string): string {
  return path.join(dataDirectory, "protocol-logs");
}

// T3 Code keeps its engine logs by the same two numbers.
const maxLogAgeMs = 14 * 24 * 60 * 60 * 1_000;
const maxLogsBytes = 512 * 1_024 * 1_024;
/** A log written to this recently belongs to a session at work and stays, whatever its size. */
const atWorkMs = 60 * 60 * 1_000;
/** The names `createProviderProtocolLogger` gives, with the number of an archive. */
const logFileName = /^(events\.[\w-][\w.-]*\.[\w-][\w.-]*\.log)(?:\.[1-9]\d*)?$/u;

/**
 * Removes the logs nobody wrote to for 14 days, then the oldest until all of them take 512 MiB. A
 * log goes with its archives. Only regular files with a log's own name, directly in the directory,
 * are ever looked at: no other file, no link and nothing behind one.
 */
export async function pruneProtocolLogs(directory: string, now = Date.now()): Promise<void> {
  const root = await lstat(directory).catch(() => undefined);
  if (!root?.isDirectory()) return;
  const logs = new Map<string, { files: string[]; bytes: number; writtenAt: number }>();
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.isFile() ? logFileName.exec(entry.name)?.[1] : undefined;
    if (!name) continue;
    const file = path.join(directory, entry.name);
    const found = await lstat(file).catch(() => undefined);
    if (!found?.isFile()) continue;
    const log = logs.get(name) ?? { files: [], bytes: 0, writtenAt: 0 };
    log.files.push(file);
    log.bytes += found.size;
    log.writtenAt = Math.max(log.writtenAt, found.mtimeMs);
    logs.set(name, log);
    total += found.size;
  }
  for (const log of [...logs.values()].sort((left, right) => left.writtenAt - right.writtenAt)) {
    const age = now - log.writtenAt;
    if (age < atWorkMs || (age <= maxLogAgeMs && total <= maxLogsBytes)) return;
    for (const file of log.files) await unlink(file).catch(() => undefined);
    total -= log.bytes;
  }
}

/**
 * Creates a rotating, redacted per-session NDJSON protocol event logger
 * (`events.<driver>.<session>.log`). Non-blocking and fault-tolerant: disk
 * failures never throw into the active provider session. Returns
 * `noopProtocolLogger` when no directory is configured.
 */
export function createProviderProtocolLogger(
  options: ProviderProtocolLoggerOptions,
): ProviderProtocolLogger {
  const directory = options.directory?.trim();
  if (!directory) return noopProtocolLogger;

  const driver = sanitizeSegment(options.driver);
  const sessionKey = sanitizeSegment(options.sessionKey);
  const filePath = path.join(directory, `events.${driver}.${sessionKey}.log`);
  const maxBytes = Math.max(4_096, options.maxBytes ?? defaultMaxBytes);
  const maxBackups = Math.max(1, options.maxBackups ?? defaultMaxBackups);
  const maxEntryChars = Math.max(512, options.maxEntryChars ?? defaultMaxEntryChars);
  const secrets = options.secrets ?? [];

  let closed = false;
  let dirReady = false;
  let approxBytes = -1;
  const waiting: { readonly line: string; readonly bytes: number }[] = [];
  let writing: Promise<void> | undefined;

  const rotateIfNeeded = async (nextChunkBytes: number): Promise<void> => {
    if (approxBytes < 0) {
      try {
        approxBytes = (await stat(filePath)).size;
      } catch {
        approxBytes = 0;
      }
    }
    if (approxBytes + nextChunkBytes <= maxBytes) return;
    // Shift backups: .(maxBackups - 1) -> .maxBackups, ..., active -> .1
    for (let index = maxBackups; index >= 1; index -= 1) {
      const target = `${filePath}.${index}`;
      const source = index === 1 ? filePath : `${filePath}.${index - 1}`;
      if (index === maxBackups) {
        await unlink(target).catch(() => undefined);
      }
      await rename(source, target).catch(() => undefined);
    }
    approxBytes = 0;
  };

  // An engine reports every few words it streams. What came in while one write ran goes out in the
  // next: a write for each line fell behind once some hundred sessions worked, and all that waited
  // for its turn filled the Runner's memory.
  const write = async (): Promise<void> => {
    while (waiting.length > 0) {
      try {
        if (!dirReady) {
          await mkdir(directory, { recursive: true });
          dirReady = true;
        }
        await rotateIfNeeded(waiting[0]!.bytes);
        // As many as the file has room for, and always the first.
        let bytes = 0;
        let count = 0;
        for (const entry of waiting) {
          if (count > 0 && approxBytes + bytes + entry.bytes > maxBytes) break;
          bytes += entry.bytes;
          count += 1;
        }
        const lines = waiting.splice(0, count).map(({ line }) => line);
        await appendFile(filePath, lines.join(""), { encoding: "utf8", mode: 0o600 });
        approxBytes += bytes;
      } catch {
        waiting.length = 0;
      }
    }
    writing = undefined;
  };

  const enqueue = (dir: ProtocolLogDirection, event: string, data?: unknown): void => {
    if (closed || waiting.length >= maxQueuedLines) return;
    const line = serializeEntry(dir, driver, sessionKey, event, data, maxEntryChars, secrets);
    waiting.push({ line, bytes: Buffer.byteLength(line, "utf8") });
    writing ??= write();
  };

  return {
    filePath,
    logIncoming(event, data) {
      enqueue("in", event, data);
    },
    logOutgoing(event, data) {
      enqueue("out", event, data);
    },
    logMeta(event, data) {
      enqueue("meta", event, data);
    },
    logStderr(line) {
      const trimmed = line.trimEnd();
      if (trimmed.length === 0) return;
      enqueue("stderr", "stderr", trimmed);
    },
    async close() {
      closed = true;
      await writing;
    },
  };
}
