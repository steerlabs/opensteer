import { redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import type { ProviderProtocolLogger } from "./protocol-logger.js";

export interface StderrTailCollectorOptions {
  /** Maximum total UTF-8 characters retained in the rolling ring buffer. Defaults to 16 KiB. */
  readonly maxChars?: number;
  /** Maximum lines retained in the rolling ring buffer. Defaults to 80. */
  readonly maxLines?: number;
  /** Optional protocol logger to mirror stderr lines into. */
  readonly protocolLogger?: ProviderProtocolLogger;
  /** Optional callback invoked for each decoded stderr line. */
  readonly onLine?: (line: string) => void;
  /** Additional secrets to scrub from `tail()` output. */
  readonly secrets?: readonly string[];
}

export interface StderrTailCollector {
  /** Returns the current bounded, redacted stderr tail immediately without waiting. */
  tail(maxChars?: number): string;
  /** Returns the retained lines array (redacted). */
  lines(): readonly string[];
  /**
   * Waits for the stderr stream to finish draining up to `timeoutMs` (default 250ms)
   * so fast-exiting child processes flush their final crash diagnostics before the
   * caller formats an error message. Never rejects.
   */
  waitForFlush(timeoutMs?: number): Promise<string>;
  /** True once the underlying stderr stream has reached EOF or errored. */
  readonly ended: boolean;
}

const defaultMaxChars = 16_384;
const defaultMaxLines = 80;
const defaultFlushTimeoutMs = 250;

/**
 * Continuously drains a process stderr stream into a bounded rolling tail
 * buffer, optionally forwarding lines to a `ProviderProtocolLogger`, and
 * exposes a bounded `waitForFlush(250)` helper for fast-crash diagnostics.
 */
export function createStderrTailCollector(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  options: StderrTailCollectorOptions = {},
): StderrTailCollector {
  const maxChars = Math.max(256, options.maxChars ?? defaultMaxChars);
  const maxLines = Math.max(4, options.maxLines ?? defaultMaxLines);
  const secrets = options.secrets ?? [];
  const retainedLines: string[] = [];
  let retainedChars = 0;
  let partial = "";
  let ended = false;

  const pushLine = (rawLine: string): void => {
    const clean = rawLine.replace(/\r$/u, "");
    if (clean.length === 0) return;
    const bounded = clean.length > maxChars ? clean.slice(-maxChars) : clean;
    retainedLines.push(bounded);
    retainedChars += bounded.length + 1;
    while (
      retainedLines.length > maxLines ||
      (retainedLines.length > 1 && retainedChars > maxChars)
    ) {
      const dropped = retainedLines.shift();
      if (dropped !== undefined) retainedChars -= dropped.length + 1;
    }
    options.protocolLogger?.logStderr(bounded);
    options.onLine?.(bounded);
  };

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const drained = (async () => {
    try {
      for await (const chunk of stream) {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        if (!text) continue;
        partial += text;
        let newline = partial.indexOf("\n");
        while (newline !== -1) {
          pushLine(partial.slice(0, newline));
          partial = partial.slice(newline + 1);
          newline = partial.indexOf("\n");
        }
        if (partial.length > maxChars) {
          pushLine(partial.slice(0, maxChars));
          partial = partial.slice(maxChars);
        }
      }
      const trailing = decoder.decode();
      if (trailing) partial += trailing;
      if (partial.length > 0) {
        pushLine(partial);
        partial = "";
      }
    } catch {
      // Stream close/reset errors during teardown must never become unhandled rejections.
    } finally {
      ended = true;
    }
  })();

  const formatTail = (limitChars = 2_000): string => {
    const combined = [...retainedLines, ...(partial.trim() ? [partial.trim()] : [])]
      .join("\n")
      .trim();
    if (!combined) return "";
    const redacted = redactNetworkCredentials(combined, secrets);
    return redacted.length > limitChars ? redacted.slice(-limitChars) : redacted;
  };

  return {
    get ended() {
      return ended;
    },
    lines() {
      return retainedLines.map((line) => redactNetworkCredentials(line, secrets));
    },
    tail(limitChars = 2_000) {
      return formatTail(limitChars);
    },
    async waitForFlush(timeoutMs = defaultFlushTimeoutMs): Promise<string> {
      if (!ended && timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          drained,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
      return formatTail();
    },
  };
}

/** Convenience helper matching T3 Code's bounded stderr EOF flush pattern. */
export async function waitForStderrTail(
  collector: StderrTailCollector | undefined,
  timeoutMs = defaultFlushTimeoutMs,
  maxChars = 2_000,
): Promise<string> {
  if (!collector) return "";
  await collector.waitForFlush(timeoutMs);
  return collector.tail(maxChars);
}
