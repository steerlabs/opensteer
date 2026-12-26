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
/** Opening the file costs far more than a line does, so a stream's lines are written together. */
const appendIntervalMs = 1_000;
const fullBufferBytes = 64 * 1_024;
/** Leaves the rest of the queue for lines that arrive while these are written. */
const fullBufferLines = maxQueuedLines / 2;

const errorEventPattern = /error|fail/iu;
const sensitiveKeyPattern =
  /(?:api[_-]?key|auth(?:orization)?|bearer|cookie|credential|password|passwd|private[_-]?key|refresh[_-]?token|secret|session[_-]?token|token)/iu;
const secretValuePattern =
  /\b(?:sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{16,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,})\b/gu;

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
 * The queues of the log files that have lines to write. A task's next session can log while its last
 * one is still closing: with a queue each, their lines would change places and both would rotate the
 * file at once.
 */
const logFileQueues = new Map<string, ReturnType<typeof createLogFileQueue>>();

function createLogFileQueue(filePath: string, maxBytes: number, maxBackups: number) {
  let dirReady = false;
  /** Lines accepted and not yet written: those waiting and those being written. */
  let queued = 0;
  let waiting: { readonly text: string; readonly bytes: number }[] = [];
  let waitingBytes = 0;
  let timer: NodeJS.Timeout | undefined;
  let approxBytes = -1;
  let tail: Promise<void> = Promise.resolve();

  const rotate = async (): Promise<void> => {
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

  const append = async (lines: typeof waiting): Promise<void> => {
    if (!dirReady) {
      await mkdir(path.dirname(filePath), { recursive: true });
      dirReady = true;
    }
    if (approxBytes < 0) {
      approxBytes = await stat(filePath).then(
        ({ size }) => size,
        () => 0,
      );
    }
    let text = "";
    let bytes = 0;
    const write = async () => {
      if (!text) return;
      await appendFile(filePath, text, { encoding: "utf8", mode: 0o600 });
      approxBytes += bytes;
      text = "";
      bytes = 0;
    };
    for (const line of lines) {
      if (approxBytes + bytes + line.bytes > maxBytes) {
        await write();
        await rotate();
      }
      text += line.text;
      bytes += line.bytes;
    }
    await write();
  };

  /** Writes what waits, after any write under way. */
  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.length === 0) return;
    const lines = waiting;
    waiting = [];
    waitingBytes = 0;
    tail = tail.then(async () => {
      await append(lines).catch(() => undefined);
      queued -= lines.length;
      if (queued === 0) logFileQueues.delete(filePath);
    });
  };

  return {
    /** `explains`: what tells why an engine failed goes at once, and not down with the lines before. */
    add(line: () => string, explains: boolean): void {
      if (queued >= maxQueuedLines) return;
      const text = line();
      const bytes = Buffer.byteLength(text, "utf8");
      if (explains) flush();
      waiting.push({ text, bytes });
      waitingBytes += bytes;
      queued += 1;
      if (explains || waitingBytes >= fullBufferBytes || waiting.length >= fullBufferLines) flush();
      // Holds the process until it is written, as a write under way does.
      else timer ??= setTimeout(flush, appendIntervalMs);
    },
    async drain(): Promise<void> {
      flush();
      await tail;
    },
  };
}

/**
 * Creates a rotating, redacted per-session NDJSON protocol event logger
 * (`events.<driver>.<session>.log`). Non-blocking and fault-tolerant: disk
 * failures never throw into the active provider session. Streamed frames reach
 * the file within a second; what the engine says as it fails, at once. Returns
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

  const enqueue = (dir: ProtocolLogDirection, event: string, data?: unknown): void => {
    if (closed) return;
    let queue = logFileQueues.get(filePath);
    if (!queue) {
      queue = createLogFileQueue(filePath, maxBytes, maxBackups);
      logFileQueues.set(filePath, queue);
    }
    queue.add(
      () => serializeEntry(dir, driver, sessionKey, event, data, maxEntryChars, secrets),
      // Only traffic streams. Stderr, errors and the adapter's own notes (exits, timeouts) are rare.
      dir === "stderr" || dir === "meta" || errorEventPattern.test(event),
    );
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
      await logFileQueues.get(filePath)?.drain();
    },
  };
}
