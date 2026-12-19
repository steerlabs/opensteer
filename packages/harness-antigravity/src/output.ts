import { OpensteerError } from "@opensteer/core";
import {
  createStderrTailCollector,
  waitForStderrTail,
  type ProviderProtocolLogger,
} from "@opensteer/harness";
import { antigravityAuthStdoutPrefix, antigravityBrowserMarker } from "./environment.js";
import { parseAntigravityAuthorizationUrl } from "./oauth.js";

const maximumProtocolLineBytes = 32 * 1_024 * 1_024;
const maximumAuthLineCharacters = 20_000;

type AuthorizationListener = (authorizationUrl: string) => Promise<void> | void;

/** Removes Antigravity's human auth line before ACP's NDJSON parser sees it. */
export function transformAntigravityStdout(
  stdout: AsyncIterable<Buffer>,
  onAuthorizationUrl?: AuthorizationListener,
): AsyncIterable<Buffer> {
  return (async function* () {
    let pending = Buffer.alloc(0);
    for await (const chunk of stdout) {
      pending = Buffer.concat([pending, chunk], pending.byteLength + chunk.byteLength);
      if (pending.byteLength > maximumProtocolLineBytes) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Antigravity sent an oversized protocol line",
        });
      }
      for (;;) {
        const newline = pending.indexOf(10);
        if (newline < 0) break;
        const line = pending.subarray(0, newline + 1);
        pending = pending.subarray(newline + 1);
        if (await captureStdoutAuthorization(line, onAuthorizationUrl)) continue;
        yield line;
      }
    }
    if (pending.byteLength > 0) {
      if (!(await captureStdoutAuthorization(pending, onAuthorizationUrl))) yield pending;
    }
  })();
}

async function captureStdoutAuthorization(
  line: Buffer,
  listener: AuthorizationListener | undefined,
): Promise<boolean> {
  const text = line.toString("utf8").replace(/\r?\n$/u, "");
  if (!text.startsWith(antigravityAuthStdoutPrefix)) return false;
  const authorization = parseAntigravityAuthorizationUrl(
    text.slice(antigravityAuthStdoutPrefix.length),
  );
  if (!listener) throw authenticationRequired();
  await listener(authorization.authorizationUrl);
  return true;
}

export interface AntigravityStderrConsumer {
  /** Resolves once stderr reaches EOF (or rejects if an auth line fails validation/handling). */
  readonly done: Promise<void>;
  /** Returns the current bounded, redacted stderr tail immediately without waiting. */
  tail(maxChars?: number): string;
  /** Waits briefly for stderr EOF flush and returns the bounded, redacted tail. */
  waitForTail(timeoutMs?: number, maxChars?: number): Promise<string>;
}

/**
 * Drains Antigravity stderr through a bounded, redacted tail collector while
 * intercepting validated OAuth browser/stdout authorization URLs.
 */
export function createAntigravityStderrConsumer(
  stderr: AsyncIterable<Buffer | Uint8Array | string>,
  options: {
    readonly onAuthorizationUrl?: AuthorizationListener;
    readonly onError?: (error: unknown) => void;
    readonly protocolLogger?: ProviderProtocolLogger;
    readonly secrets?: readonly string[];
  } = {},
): AntigravityStderrConsumer {
  let firstError: unknown;
  let hasError = false;
  let authChain: Promise<void> = Promise.resolve();

  const recordError = (error: unknown): void => {
    if (hasError) return;
    hasError = true;
    firstError = error;
    options.onError?.(error);
  };

  const inspectLine = (line: string): void => {
    if (hasError || line.length > maximumAuthLineCharacters) return;
    let value: string | undefined;
    if (line.startsWith(antigravityAuthStdoutPrefix)) {
      value = line.slice(antigravityAuthStdoutPrefix.length);
    } else if (line.startsWith(antigravityBrowserMarker)) {
      try {
        const parsed: unknown = JSON.parse(line.slice(antigravityBrowserMarker.length));
        if (typeof parsed === "string") value = parsed;
      } catch {
        recordError(
          new OpensteerError({
            code: "harness_error",
            message: "Antigravity returned an invalid browser sign-in request",
          }),
        );
        return;
      }
    }
    if (!value) return;
    let authorizationUrl: string;
    try {
      authorizationUrl = parseAntigravityAuthorizationUrl(value).authorizationUrl;
    } catch (error) {
      recordError(error);
      return;
    }
    if (!options.onAuthorizationUrl) {
      recordError(authenticationRequired());
      return;
    }
    const listener = options.onAuthorizationUrl;
    authChain = authChain.then(async () => {
      if (hasError) return;
      try {
        await listener(authorizationUrl);
      } catch (error) {
        recordError(error);
      }
    });
  };

  const collector = createStderrTailCollector(stderr, {
    onLine: inspectLine,
    ...(options.protocolLogger ? { protocolLogger: options.protocolLogger } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
  });

  const done = (async () => {
    // Wait until the underlying collector drains all chunks, then settle auth callbacks.
    while (!collector.ended) {
      await collector.waitForFlush(60_000);
    }
    await authChain;
    if (hasError) throw firstError;
  })();

  return {
    done,
    tail: (maxChars = 2_000) => collector.tail(maxChars),
    waitForTail: (timeoutMs = 250, maxChars = 2_000) =>
      waitForStderrTail(collector, timeoutMs, maxChars),
  };
}

/** Captures validated OAuth URLs from stderr and returns the bounded redacted tail. */
export async function consumeAntigravityStderr(
  stderr: AsyncIterable<Buffer>,
  onAuthorizationUrl?: AuthorizationListener,
): Promise<string> {
  const consumer = createAntigravityStderrConsumer(
    stderr,
    onAuthorizationUrl ? { onAuthorizationUrl } : {},
  );
  await consumer.done;
  return consumer.tail();
}

/** Strips internal supervisor exit boilerplate while preserving real Antigravity stderr lines. */
export function filterAntigravityStderrTail(tail: string): string {
  return tail
    .split("\n")
    .filter((line) => !line.trim().startsWith("opensteer-process-supervisor:"))
    .join("\n")
    .trim();
}

export function authenticationRequired(): OpensteerError {
  return new OpensteerError({
    code: "harness_error",
    message: "Antigravity requires Google authentication",
  });
}

export function isAntigravityAuthenticationRequired(error: unknown): boolean {
  return (
    error instanceof OpensteerError &&
    error.message === "Antigravity requires Google authentication"
  );
}
