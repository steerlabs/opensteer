import {
  OpensteerError,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  parseUsageLimitResetAt,
} from "@opensteer/core";
import type {
  AcpPromptOutcomeCheck,
  AcpPromptOutcomeFailure,
  AcpPromptOutcomeWatchContext,
  AcpPromptResult,
} from "@opensteer/harness-acp";
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { plannerResponseHasToolCalls } from "./child-work.js";
import { authenticationRequired } from "./output.js";
import { antigravityManagedPath, antigravityProfileRoot } from "./profile-paths.js";

// CORTEX_STEP_TYPE_USER_INPUT / PLANNER_RESPONSE / ERROR_MESSAGE in the native trajectory.
const userInputStepType = 14;
const plannerResponseStepType = 15;
const errorStepType = 17;
const doneStepStatus = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const maxErrorPayloadBytes = 16_384;
const maxPlannerPayloadBytes = 1_048_576;
const maxDetailsChars = 2_000;

// The Go harness's rendering of a Google API error.
const apiErrorPattern =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/su;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const statusErrorPattern = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const jsonErrorStartPattern = /\{\s*"error"\s*:/gu;
// Matches both Go map format (`reason:QUOTA_EXHAUSTED`) and JSON (`"reason": "QUOTA_EXHAUSTED"`).
const quotaExhaustedPattern = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/u;
const validationRequiredReasonPattern = /\breason"?\s*:\s*"?VALIDATION_REQUIRED\b/u;
const validationUrlPattern = /\bvalidation_url"?\s*:\s*"?(https?:\/\/[^\s\]",}]+)/u;

const quotaResetTimestampPattern = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/u;
const quotaResetDelayPattern =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|\u00B5s|\u03BCs|ms|h|m|s))+)(?=[\s\]",}]|$)/u;
const retryDelayPattern =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|\u00B5s|\u03BCs|ms|h|m|s))+)(?=[\s\]",}]|$)/u;
const resetsInPattern =
  /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|\u00B5s|\u03BCs|ms|h|m|s))+)(?!\w|\.\d)/u;
const durationPartPattern = /(\d+(?:\.\d+)?)(ns|us|\u00B5s|\u03BCs|ms|h|m|s)/gu;
const durationUnitMs: Readonly<Record<string, number>> = {
  h: 3_600_000,
  m: 60_000,
  ms: 1,
  ns: 1e-6,
  s: 1_000,
  us: 0.001,
  "\u00B5s": 0.001,
  "\u03BCs": 0.001,
};

const streamIdleTimeoutPattern = /\brequest failed: stream idle timeout\b/u;
const networkIssuePattern =
  /There was a network issue connecting to the server, please try again\./u;
const transportErrorPattern =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/u;

// Claude rejects a saved thinking block without a valid signature. It sits in
// the native history, so every later prompt to that session fails the same way.
export const invalidThinkingSignaturePattern =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/u;
const nativeSessionIdPattern = /^[\w-]+$/u;
const conversationSegments = ["antigravity-acp", "conversations"] as const;

export const brokenAntigravitySessionMessage =
  "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.";

const ValidationErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.literal(403),
    details: z.array(z.unknown()),
    status: z.literal("PERMISSION_DENIED"),
  }),
});

const ValidationErrorInfoSchema = z.object({
  "@type": z.literal("type.googleapis.com/google.rpc.ErrorInfo"),
  domain: z.literal("cloudcode-pa.googleapis.com"),
  metadata: z
    .object({
      validation_url: z.string().optional(),
    })
    .optional(),
  reason: z.literal("VALIDATION_REQUIRED"),
});

interface LastStep {
  readonly payload: Uint8Array | null;
  readonly plannerFinal: boolean;
  readonly reachedModel: boolean;
  readonly status: number | null;
  readonly type: number;
}

export function sanitizeAntigravityFailureMessage(message: string): string {
  // Keep the full payload (already bounded by maxErrorPayloadBytes) until
  // AcpHarnessSession applies named-secret redaction and final truncation, so
  // a secret spanning the 2,000-character cut cannot survive half-sliced.
  return message
    .replace(/Bearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[REDACTED]")
    .replace(
      /\b(api[ _-]?key|authorization|credential|password|secret|token)\s*[:=]\s*[^,\s]+/giu,
      "$1=[REDACTED]",
    )
    .replace(/[\r\n\0]+/gu, " ")
    .trim();
}

export function brokenAntigravitySessionError(): OpensteerError {
  return new OpensteerError({
    code: harnessSessionBrokenFailureCode,
    message: brokenAntigravitySessionMessage,
    retryable: true,
  });
}

function balancedSlice(
  text: string,
  start: number,
  openChar: string,
  closeChar: string,
): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  const limit = Math.min(text.length, start + maxErrorPayloadBytes);
  for (let index = start; index < limit; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function safeHttpUrl(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts `VALIDATION_REQUIRED` details (including `validation_url`) from either
 * a Google RPC JSON error envelope or Antigravity's Go map `Details:` representation.
 */
export function extractAntigravityValidationRequired(
  text: string,
): { readonly validationUrl?: string } | undefined {
  for (const match of text.matchAll(jsonErrorStartPattern)) {
    const raw = balancedSlice(text, match.index!, "{", "}");
    if (raw === undefined) continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      continue;
    }
    const envelope = ValidationErrorEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) continue;
    for (const detail of envelope.data.error.details) {
      const info = ValidationErrorInfoSchema.safeParse(detail);
      if (info.success) {
        const validationUrl = safeHttpUrl(info.data.metadata?.validation_url);
        return validationUrl ? { validationUrl } : {};
      }
    }
  }
  if (validationRequiredReasonPattern.test(text)) {
    const validationUrl = safeHttpUrl(validationUrlPattern.exec(text)?.[1]);
    return validationUrl ? { validationUrl } : {};
  }
  return undefined;
}

/**
 * Parses quota/rate-limit reset timestamps from Antigravity payloads:
 * - `quotaResetTimeStamp` ISO strings
 * - `quotaResetDelay` / `retryDelay` / `Resets in ...` compound durations
 * - Fallback to `@opensteer/core`'s `parseUsageLimitResetAt`
 */
export function parseAntigravityResetAt(text: string, nowMs: number = Date.now()): string | null {
  const timestamp = quotaResetTimestampPattern.exec(text)?.[1];
  if (timestamp !== undefined) {
    const parsed = Date.parse(timestamp);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const durationText =
    quotaResetDelayPattern.exec(text)?.[1] ??
    retryDelayPattern.exec(text)?.[1] ??
    resetsInPattern.exec(text)?.[1];
  if (durationText !== undefined) {
    let totalMs = 0;
    for (const part of durationText.matchAll(durationPartPattern)) {
      totalMs += Number(part[1]) * (durationUnitMs[part[2]!] ?? 0);
    }
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return new Date(nowMs + totalMs).toISOString();
    }
  }
  return parseUsageLimitResetAt(text, nowMs);
}

function trimAtControlCharacter(value: string): string {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const isBinaryControl =
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127;
    if (isBinaryControl) return value.slice(0, index).trim();
  }
  return value.trim();
}

/** Extracts non-empty `Details: ...` following an `Error NNN, Message: ..., Status: ...` match. */
export function extractAntigravityApiDetails(
  text: string,
  afterStatusIndex: number,
): string | undefined {
  const rest = text.slice(afterStatusIndex);
  const prefix = /^,\s*Details:\s*/u.exec(rest);
  if (!prefix) return undefined;
  const start = afterStatusIndex + prefix[0].length;
  const firstChar = text[start];
  let raw: string;
  if (firstChar === "[" || firstChar === "{") {
    raw =
      balancedSlice(text, start, firstChar, firstChar === "[" ? "]" : "}") ??
      text.slice(start, start + maxDetailsChars).split(/[\r\n\0]/u, 1)[0] ??
      "";
  } else {
    raw = text.slice(start, start + maxDetailsChars).split(/[\r\n\0]/u, 1)[0] ?? "";
  }
  // Drop trailing non-printable binary bytes from protobuf step payloads.
  const printable = trimAtControlCharacter(raw);
  if (!printable || printable === "[]" || printable === "{}" || printable === "null") {
    return undefined;
  }
  return printable.length > maxDetailsChars ? `${printable.slice(0, maxDetailsChars)}…` : printable;
}

interface ParsedApiError {
  readonly details?: string;
  readonly httpStatus: number;
  readonly message: string;
  readonly status: string;
}

function parseApiOrStatusError(text: string): ParsedApiError | undefined {
  const apiMatch = apiErrorPattern.exec(text);
  if (apiMatch) {
    const details = extractAntigravityApiDetails(text, apiMatch.index + apiMatch[0].length);
    return {
      ...(details ? { details } : {}),
      httpStatus: Number(apiMatch[1]),
      message: apiMatch[2]!.trim(),
      status: apiMatch[3]!.trim(),
    };
  }
  const statusMatch = statusErrorPattern.exec(text);
  if (statusMatch) {
    return {
      httpStatus: Number(statusMatch[2]),
      message: statusMatch[3]!.trim(),
      status: statusMatch[1]!.trim(),
    };
  }
  return undefined;
}

function appendResetHintIfMissing(message: string, resetAt: string | null): string {
  if (!resetAt) return message;
  if (parseUsageLimitResetAt(message) !== null) return message;
  return `${message} (resets at ${resetAt})`;
}

function formatMessageWithDetails(message: string, details: string | undefined): string {
  const cleanMessage = sanitizeAntigravityFailureMessage(message);
  if (!details) return cleanMessage;
  const cleanDetails = sanitizeAntigravityFailureMessage(details);
  if (!cleanDetails || cleanMessage.includes(cleanDetails)) return cleanMessage;
  return cleanMessage ? `${cleanMessage} (Details: ${cleanDetails})` : `Details: ${cleanDetails}`;
}

/**
 * Classifies an Antigravity error payload (from SQLite error step, stderr
 * diagnostic block, or RPC error message) into an actionable `OpensteerError`.
 *
 * Only `INVALID_THINKING_SIGNATURE` returns `harness_session_broken`; reusable
 * 429/5xx/transport/validation errors keep the session alive.
 */
export function classifyAntigravityErrorText(
  text: string,
  options?: {
    readonly nowMs?: number;
    readonly reachedModel?: boolean;
    readonly stopReason?: string;
  },
): OpensteerError | undefined {
  const nowMs = options?.nowMs ?? Date.now();

  // 1. Permanent thinking-signature corruption always takes highest precedence.
  if (invalidThinkingSignaturePattern.test(text)) {
    return brokenAntigravitySessionError();
  }

  // 2. HTTP 403 VALIDATION_REQUIRED must surface the verification URL instead of
  //    triggering an infinite sign-in loop.
  const validation = extractAntigravityValidationRequired(text);
  if (validation !== undefined) {
    return new OpensteerError({
      code: "forbidden",
      details: {
        providerCode: "VALIDATION_REQUIRED",
        ...(validation.validationUrl ? { validationUrl: validation.validationUrl } : {}),
      },
      message: validation.validationUrl
        ? `Verify your Google account at ${validation.validationUrl}, then retry this turn.`
        : "Verify your Google account, then retry this turn.",
      reason: "validation_required",
      retryable: false,
    });
  }

  const apiError = parseApiOrStatusError(text);
  const resetAt = parseAntigravityResetAt(text, nowMs);

  // 3. Quota exhaustion (Go map or JSON-quoted `"reason": "QUOTA_EXHAUSTED"`).
  if (quotaExhaustedPattern.test(text)) {
    const detail = apiError?.message
      ? `: ${formatMessageWithDetails(apiError.message, apiError.details)}`
      : "";
    const message = appendResetHintIfMissing(`Antigravity usage limit reached${detail}`, resetAt);
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      details: {
        providerCode: apiError?.status ?? "QUOTA_EXHAUSTED",
        ...(resetAt ? { usageLimitResetAt: resetAt } : {}),
      },
      message,
      retryable: apiError?.httpStatus !== 402,
    });
  }

  // 4. Structured API / status errors (`Error NNN, Message: ..., Status: ..., Details: ...`
  //    or `STATUS (code NNN): message`).
  if (apiError !== undefined) {
    const { details, httpStatus, message, status } = apiError;
    if (httpStatus === 402 || httpStatus === 429 || status === "RESOURCE_EXHAUSTED") {
      const formatted = formatMessageWithDetails(message, details);
      const base = formatted
        ? `Antigravity usage limit reached: ${formatted}`
        : "Antigravity usage limit reached";
      return new OpensteerError({
        code: harnessUsageLimitFailureCode,
        details: {
          providerCode: status,
          ...(resetAt ? { usageLimitResetAt: resetAt } : {}),
        },
        message: appendResetHintIfMissing(base, resetAt),
        retryable: httpStatus !== 402,
      });
    }
    if (
      httpStatus === 401 ||
      httpStatus === 403 ||
      status === "UNAUTHENTICATED" ||
      status === "PERMISSION_DENIED"
    ) {
      return authenticationRequired();
    }
    const retryable = httpStatus >= 500 || (httpStatus === 404 && options?.reachedModel === true);
    const formatted = formatMessageWithDetails(message, details);
    return new OpensteerError({
      code: "harness_error",
      details: {
        ...(Number.isFinite(httpStatus) ? { httpStatus } : {}),
        providerCode: status,
      },
      message: formatted || "Antigravity stopped this turn because of an error",
      retryable,
    });
  }

  // 5. Transient transport / network errors are retryable without breaking the session.
  const isStreamIdle = streamIdleTimeoutPattern.test(text);
  if (isStreamIdle || networkIssuePattern.test(text) || transportErrorPattern.test(text)) {
    return new OpensteerError({
      code: "harness_error",
      details: {
        providerCode: isStreamIdle ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
      },
      message: isStreamIdle
        ? "Antigravity timed out waiting for a response from the server. Retry this turn."
        : "There was a network issue connecting to Antigravity. Retry this turn.",
      retryable: true,
    });
  }

  // 6. Bare refusal with no structured error step.
  if (options?.stopReason === "refusal") {
    return new OpensteerError({
      code: "harness_error",
      message: "Antigravity refused to complete this turn",
      retryable: false,
    });
  }

  return undefined;
}

function readSteps<T>(file: string, read: (database: DatabaseSync) => T): T | undefined {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const hasSteps =
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
    return hasSteps ? read(database) : undefined;
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

function lastStepIndex(database: DatabaseSync): number {
  const row = database.prepare("SELECT max(idx) AS idx FROM steps").get() as
    { readonly idx?: unknown } | undefined;
  return typeof row?.idx === "number" ? row.idx : -1;
}

function lastStepAfter(
  startIndex: number,
  reachedModelStartIndex: number = startIndex,
  requireUserInputBetween: boolean = false,
) {
  return (database: DatabaseSync): LastStep | undefined => {
    const columns = new Set(
      (
        database.prepare("SELECT name FROM pragma_table_info('steps')").all() as readonly {
          readonly name?: unknown;
        }[]
      ).flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const hasStepFormat = columns.has("step_format");

    const row = database
      .prepare(
        `SELECT idx, step_type AS type,
           ${hasStatus ? "status" : "NULL"} AS status,
           ${hasStepFormat ? "step_format" : "NULL"} AS format,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(maxErrorPayloadBytes, startIndex) as
      | {
          readonly format?: unknown;
          readonly idx?: unknown;
          readonly payload?: unknown;
          readonly status?: unknown;
          readonly type?: unknown;
        }
      | undefined;
    if (typeof row?.type !== "number") return undefined;

    const status = typeof row.status === "number" ? row.status : null;
    let plannerFinal = row.type === plannerResponseStepType && status === doneStepStatus;
    if (plannerFinal && requireUserInputBetween) {
      plannerFinal =
        typeof row.idx === "number" &&
        database
          .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
          .get(startIndex, row.idx, userInputStepType) !== undefined;
    }
    if (plannerFinal && hasStepFormat) {
      if (row.format !== 0 || typeof row.idx !== "number") {
        plannerFinal = false;
      } else {
        const full = database
          .prepare(
            "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
          )
          .get(row.idx, maxPlannerPayloadBytes) as { readonly payload?: unknown } | undefined;
        plannerFinal =
          full?.payload instanceof Uint8Array &&
          plannerResponseHasToolCalls(full.payload) === false;
      }
    }

    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(reachedModelStartIndex, plannerResponseStepType) !== undefined;

    return {
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      plannerFinal,
      reachedModel,
      status,
      type: row.type,
    };
  };
}

function classifyTurnStep(
  result: AcpPromptResult,
  step: LastStep | undefined,
  assistantText: string,
  nowMs: number = Date.now(),
): AcpPromptOutcomeFailure | undefined {
  const errorText =
    step?.type === errorStepType
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  if (errorText === undefined && result.stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = parseApiOrStatusError(text);
  const rawMessage = apiError?.message;
  const trimmedAssistant = assistantText.trim();
  const echoesAssistant =
    trimmedAssistant.length > 0 &&
    (rawMessage === trimmedAssistant ||
      (errorText !== undefined && errorText.includes(trimmedAssistant)));

  const classified =
    classifyAntigravityErrorText(text, {
      nowMs,
      reachedModel: step?.reachedModel === true,
      stopReason: result.stopReason,
    }) ??
    new OpensteerError({
      code: "harness_error",
      message: "Antigravity stopped this turn because of an error",
    });

  return {
    discardAssistant: echoesAssistant,
    error: classified,
  };
}

interface WatchedPromptSnapshot {
  readonly existingInfo: Stats | undefined;
  readonly reachedModelStartIndex: number;
  readonly requireUserInputBetween: boolean;
  readonly root: string;
  readonly segments: readonly string[];
  readonly sessionId: string;
  readonly startIndex: number;
}

async function snapshotSessionDatabase(
  profileDirectory: string | undefined,
  sessionId: string,
  previous?: WatchedPromptSnapshot,
): Promise<WatchedPromptSnapshot | undefined> {
  if (!profileDirectory || !nativeSessionIdPattern.test(sessionId)) return undefined;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const root = await antigravityProfileRoot(profileDirectory);
  if (!root) return undefined;
  if (!(await antigravityManagedPath(root, conversationSegments, "directory"))) return undefined;

  const existing = await antigravityManagedPath(root, segments, "file");
  let startIndex: number;
  if (!existing) {
    const occupied = await lstat(join(root, ...segments)).then(
      () => true,
      () => false,
    );
    if (occupied) return undefined;
    startIndex = -1;
  } else {
    const snapshot = readSteps(existing.path, lastStepIndex);
    if (snapshot === undefined) return undefined;
    startIndex = snapshot;
  }

  const samePrevious =
    previous !== undefined &&
    previous.root === root &&
    previous.sessionId === sessionId &&
    previous.startIndex <= startIndex &&
    (previous.existingInfo === undefined ||
      (existing !== undefined &&
        previous.existingInfo.dev === existing.info.dev &&
        previous.existingInfo.ino === existing.info.ino));

  return {
    existingInfo: existing?.info,
    reachedModelStartIndex: samePrevious ? previous.startIndex : startIndex,
    requireUserInputBetween: previous !== undefined,
    root,
    segments,
    sessionId,
    startIndex,
  };
}

async function readSnapshotOutcomeStep(
  snapshot: WatchedPromptSnapshot,
): Promise<LastStep | undefined> {
  const after = await antigravityManagedPath(snapshot.root, snapshot.segments, "file");
  const sameFile =
    after !== undefined &&
    (snapshot.existingInfo === undefined ||
      (after.info.dev === snapshot.existingInfo.dev &&
        after.info.ino === snapshot.existingInfo.ino));
  if (!sameFile) return undefined;
  return readSteps(
    after.path,
    lastStepAfter(
      snapshot.startIndex,
      snapshot.reachedModelStartIndex,
      snapshot.requireUserInputBetween,
    ),
  );
}

/**
 * Antigravity reports upstream API failures (including missing Claude thinking
 * signatures, `VALIDATION_REQUIRED`, quota exhaustion, and transport errors) as
 * a chat message and `end_turn`. Its native session SQLite database ends that
 * turn with an error step, so this observer snapshots `max(idx)` before a
 * prompt and reads only steps added by that prompt, read-only, from this
 * session's own unlinked database.
 */
export async function watchAntigravityPromptOutcome(
  profileDirectory: string | undefined,
  sessionId: string,
): Promise<AcpPromptOutcomeCheck> {
  const snapshot = await snapshotSessionDatabase(profileDirectory, sessionId);
  if (!snapshot) {
    return (result, { assistantText }) => classifyTurnStep(result, undefined, assistantText);
  }
  return async (result, { assistantText }) => {
    const step = await readSnapshotOutcomeStep(snapshot);
    return classifyTurnStep(result, step, assistantText);
  };
}

/**
 * Evaluates a SQLite snapshot when a silent prompt trips the 15-minute ACP
 * inactivity watchdog: returns `"completed"` when Antigravity already wrote a
 * final tool-free `PLANNER_RESPONSE` (`status === 3`), returns a failure when
 * an error step was written, or `undefined` when the turn is genuinely stuck.
 */
export async function checkAntigravityInactivityCompletion(input: {
  readonly assistantText: string;
  readonly profileDirectory: string | undefined;
  readonly sessionId: string;
  readonly snapshot?: WatchedPromptSnapshot;
}): Promise<"completed" | AcpPromptOutcomeFailure | undefined> {
  const snapshot =
    input.snapshot ??
    (await (async () => {
      if (!input.profileDirectory || !nativeSessionIdPattern.test(input.sessionId))
        return undefined;
      const root = await antigravityProfileRoot(input.profileDirectory);
      if (!root) return undefined;
      if (!(await antigravityManagedPath(root, conversationSegments, "directory")))
        return undefined;
      return {
        existingInfo: undefined,
        reachedModelStartIndex: -1,
        requireUserInputBetween: false,
        root,
        segments: [...conversationSegments, `${input.sessionId}.db`],
        sessionId: input.sessionId,
        startIndex: -1,
      } satisfies WatchedPromptSnapshot;
    })());
  if (!snapshot) return undefined;
  const step = await readSnapshotOutcomeStep(snapshot);
  const failure = classifyTurnStep({ stopReason: "end_turn" }, step, input.assistantText);
  if (failure !== undefined) return failure;
  return step?.plannerFinal === true ? "completed" : undefined;
}

export interface AntigravityTurnOutcomeTracker {
  watchPromptOutcome(context: AcpPromptOutcomeWatchContext): Promise<AcpPromptOutcomeCheck>;
  checkInactivityCompletion(
    context: AcpPromptOutcomeWatchContext & { readonly assistantText: string },
  ): Promise<"completed" | AcpPromptOutcomeFailure | undefined>;
}

/**
 * Connects `watchPromptOutcome` (prompt start snapshot) to `checkInactivityCompletion`
 * (15m watchdog SQLite `plannerFinal` check) for one Antigravity session.
 */
export function createAntigravityTurnOutcomeTracker(): AntigravityTurnOutcomeTracker {
  let latestSnapshot: WatchedPromptSnapshot | undefined;
  let unsettledPrompts = 0;
  return {
    async watchPromptOutcome({ context, providerSessionReference }) {
      const previous = unsettledPrompts > 0 ? latestSnapshot : undefined;
      const snapshot = await snapshotSessionDatabase(
        context.providerState.providerHomeDirectory,
        providerSessionReference,
        previous,
      );
      latestSnapshot = snapshot;
      unsettledPrompts += 1;
      let settled = false;
      const markSettled = () => {
        if (settled) return;
        settled = true;
        unsettledPrompts = Math.max(0, unsettledPrompts - 1);
      };
      if (!snapshot) {
        return (result, { assistantText }) => {
          markSettled();
          return classifyTurnStep(result, undefined, assistantText);
        };
      }
      return async (result, { assistantText }) => {
        markSettled();
        const step = await readSnapshotOutcomeStep(snapshot);
        return classifyTurnStep(result, step, assistantText);
      };
    },
    async checkInactivityCompletion({ assistantText, context, providerSessionReference }) {
      return checkAntigravityInactivityCompletion({
        assistantText,
        profileDirectory: context.providerState.providerHomeDirectory,
        sessionId: providerSessionReference,
        ...(latestSnapshot && latestSnapshot.sessionId === providerSessionReference
          ? { snapshot: latestSnapshot }
          : {}),
      });
    },
  };
}
