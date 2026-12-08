import { OpensteerError, harnessUsageLimitFailureCode } from "@opensteer/core";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import type { StructuredError } from "./protocol.js";

export class OpencodeHttpError extends Error {
  readonly status: number;
  readonly tag: string | undefined;

  constructor(status: number, tag?: string) {
    super(`OpenCode returned HTTP ${status}${tag ? ` (${tag})` : ""}`);
    this.status = status;
    this.tag = tag;
  }
}

export class OpencodeProtocolError extends Error {}
export class OpencodeTransportError extends Error {}
export class OpencodeStreamClosedError extends Error {}
export class OpencodeStreamOpenTimeoutError extends Error {}
export class OpencodeStreamSilentError extends Error {
  readonly silentMs: number;

  constructor(silentMs: number) {
    super(`OpenCode event stream was silent for ${silentMs}ms`);
    this.silentMs = silentMs;
  }
}

export class OpencodeServerExitedError extends Error {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: string;

  constructor(code: number | null, signal: NodeJS.Signals | null, stderrTail: string) {
    super(
      `OpenCode server exited (${signal ?? code ?? "unknown status"})${stderrTail ? `: ${stderrTail}` : ""}`,
    );
    this.code = code;
    this.signal = signal;
    this.stderrTail = stderrTail;
  }
}

export function permanentOpencodeFailure(error: unknown): boolean {
  return (
    error instanceof OpencodeProtocolError ||
    (error instanceof OpencodeHttpError &&
      error.status < 500 &&
      ![408, 425, 429].includes(error.status))
  );
}

export function describeCause(error: unknown): string {
  const descriptions: string[] = [];
  const visited = new Set<unknown>();
  while (error instanceof Error && !visited.has(error) && descriptions.length < 5) {
    visited.add(error);
    const code = nodeErrorCode(error);
    descriptions.push(`${error.message}${code ? ` (${code})` : ""}`);
    error = error.cause;
  }
  return descriptions.join(": ");
}

export function redactOpencode(message: string, secrets: readonly string[]): string {
  return redactNetworkCredentials(message, secrets).replace(
    /authorization\s*["']?\s*[:=]\s*["']?(?:basic|bearer)\s+[^\s"',;]+/giu,
    "Authorization: [redacted]",
  );
}

export function harnessFailure(
  error: unknown,
  operation: string,
  secrets: readonly string[],
): OpensteerError {
  if (
    error instanceof OpensteerError &&
    !error.cause &&
    redactOpencode(error.message, secrets) === error.message
  )
    return error;
  const detail = redactOpencode(describeCause(error), secrets);
  return new OpensteerError({
    cause: error,
    code: error instanceof OpensteerError ? error.code : "harness_error",
    message: detail ? `${operation}: ${detail}` : operation,
    retryable: error instanceof OpensteerError ? error.retryable : !permanentOpencodeFailure(error),
  });
}

export function providerFailure(
  error: StructuredError | undefined,
  secrets: readonly string[],
): OpensteerError {
  const limited =
    error &&
    (error.status === 429 ||
      error.type === "provider.rate-limit" ||
      (error.type === "provider.quota" && error.status !== 402));
  return new OpensteerError({
    code: "harness_error",
    message: redactOpencode(error?.message ?? "OpenCode execution failed", secrets),
    ...(limited ? { details: { failureCode: harnessUsageLimitFailureCode } } : {}),
    retryable: !limited && (error?.status ?? 0) >= 500,
  });
}
