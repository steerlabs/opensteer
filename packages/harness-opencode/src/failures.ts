import {
  freeModelUnreachable,
  freeModelUsedUp,
  OpensteerError,
  harnessUsageLimitFailureCode,
} from "@opensteer/core";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { isRecord } from "@opensteer/shared/isRecord";
import type { StructuredError } from "./protocol.js";

const secretValuePattern =
  /\b(?:sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,})\b/gu;

const databaseLockedPattern = /SQLITE_BUSY|database is locked/iu;
const anthropicUsageLimitPattern = /^You've hit your [^\n\u00B7]*\blimit\b/iu;
const anthropicResetAtPattern = /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/iu;

export class OpencodeHttpError extends Error {
  readonly status: number;
  readonly tag: string | undefined;
  readonly body: string | undefined;

  constructor(status: number, tag?: string, body?: string) {
    const suffix = body ? `: ${body}` : "";
    super(`OpenCode returned HTTP ${status}${tag ? ` (${tag})` : ""}${suffix}`);
    this.status = status;
    this.tag = tag;
    this.body = body;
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
  readonly databaseLocked: boolean;

  constructor(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
    fullStderr = stderrTail,
  ) {
    super(
      `OpenCode server exited (${signal ?? code ?? "unknown status"})${stderrTail ? `: ${stderrTail}` : ""}`,
    );
    this.code = code;
    this.signal = signal;
    this.stderrTail = stderrTail;
    this.databaseLocked =
      isDatabaseLockedMessage(fullStderr) || isDatabaseLockedMessage(stderrTail);
  }
}

export function isDatabaseLockedMessage(text: string): boolean {
  return databaseLockedPattern.test(text);
}

export function isDatabaseLockedError(error: unknown): boolean {
  if (error instanceof OpencodeServerExitedError) return error.databaseLocked;
  if (error instanceof Error) {
    if (isDatabaseLockedMessage(error.message)) return true;
    if (error.cause !== undefined && error.cause !== error) {
      return isDatabaseLockedError(error.cause);
    }
  }
  return false;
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
  return redactNetworkCredentials(message, secrets)
    .replace(
      /authorization\s*["']?\s*[:=]\s*["']?(?:basic|bearer)\s+[^\s"',;]+/giu,
      "Authorization: [redacted]",
    )
    .replace(/\b(?:basic|bearer)\s+[A-Za-z0-9._~+/=-]{8,}/giu, (match) => {
      const scheme = match.slice(0, match.indexOf(" "));
      return `${scheme} [redacted]`;
    })
    .replace(secretValuePattern, "[redacted]");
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

export function parseAnthropicUsageLimit(
  message: string | undefined,
): { readonly resetAt: string | null } | undefined {
  if (!message || !anthropicUsageLimitPattern.test(message.trim())) return undefined;
  return {
    resetAt: anthropicResetAtPattern.exec(message)?.[1] ?? null,
  };
}

export function parseUsageLimitResetAt(responseBody: string | undefined): string | undefined {
  if (!responseBody) return undefined;
  try {
    const parsed: unknown = JSON.parse(responseBody);
    if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
    const resetsAt = parsed.error.resets_at;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return undefined;
    const date = new Date(resetsAt * 1_000);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  } catch {
    return undefined;
  }
}

/**
 * Nothing answered at the address of one of OpenCode's free models. OpenCode's words for it are
 * the network's; with a person's own provider they may name an address only the person can mend.
 */
export function freeModelRefused(error: StructuredError | undefined, freeModel: boolean): boolean {
  return freeModel && error?.type === "provider.transport";
}

export function freeModelUnreachableFailure(): OpensteerError {
  return new OpensteerError({
    code: "harness_error",
    message: `${freeModelUnreachable.title}. ${freeModelUnreachable.detail}`,
    // The words already say to try again; the screen would say it a second time.
    retryable: false,
  });
}

export function providerFailure(
  error: StructuredError | undefined,
  secrets: readonly string[],
  freeModel = false,
): OpensteerError {
  if (freeModelRefused(error, freeModel)) return freeModelUnreachableFailure();
  const anthropicLimit = parseAnthropicUsageLimit(error?.message);
  // OpenCode's own words offer its subscription, which nobody here has heard of.
  const freeLimit = error?.type === "provider.free-limit";
  const limited = Boolean(
    error &&
    (freeLimit ||
      error.status === 429 ||
      error.type === "provider.rate-limit" ||
      (error.type === "provider.quota" && error.status !== 402) ||
      anthropicLimit !== undefined),
  );
  const resetAt = anthropicLimit?.resetAt ?? parseUsageLimitResetAt(error?.response?.body);
  return new OpensteerError({
    code: "harness_error",
    message: freeLimit
      ? `${freeModelUsedUp.title}. ${freeModelUsedUp.signIn}`
      : redactOpencode(error?.message ?? "OpenCode execution failed", secrets),
    ...(limited
      ? {
          details: {
            failureCode: harnessUsageLimitFailureCode,
            ...(resetAt ? { resetAt } : {}),
          },
        }
      : {}),
    retryable: !limited && (error?.status ?? 0) >= 500,
  });
}
