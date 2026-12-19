import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { isRecord } from "@opensteer/shared/isRecord";

export const CLAUDE_CONVERSATION_NOT_FOUND_PREFIX = "No conversation found with session ID:";

export const CLAUDE_ROOT_REFUSAL_TEXT =
  "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";

const conversationNotFoundPatterns = [
  /No conversation found with session ID:/iu,
  /\bInvalid session ID\b/iu,
  /\bSession\s+[0-9a-f-]{8,}\s+not found\b/iu,
];

const rootRefusalPattern =
  /--dangerously-skip-permissions\s+cannot\s+be\s+used\s+with\s+root\/sudo/iu;

const bypassDisabledPatterns = [
  /\bdisableBypassPermissionsMode\b/iu,
  /\bbypassPermissions\b[^\r\n]*(?:disabled|not allowed|refused|blocked|unavailable)/iu,
  /\bbypass\s+permissions\s+mode\s+(?:is\s+)?(?:disabled|not allowed|blocked|unavailable)/iu,
  /--dangerously-skip-permissions\b[^\r\n]*(?:disabled|not allowed|disallowed|blocked)/iu,
];

const edeDiagnosticPrefix = "[ede_diagnostic]";

const gateway503RateLimitPattern =
  /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/u;

const gateway429CooldownPrefix =
  "API Error: Request rejected (429) \u00B7 All credentials for model ";

const gateway429CooldownDirectPattern =
  /^API Error: Request rejected \(429\) \u00B7 All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/u;

const gateway429CooldownLastErrorPattern =
  /^API Error: Request rejected \(429\) \u00B7 All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(last error: [\s\S]*\) \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)$/u;

const genericResetAfterPattern = /\(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/u;

const benignPostTerminalSystemSubtypes: ReadonlySet<string> = new Set([
  "commands_changed",
  "elicitation_complete",
  "files_persisted",
  "hook_progress",
  "hook_response",
  "hook_started",
  "informational",
  "memory_recall",
  "notification",
  "plugin_install",
  "session_state_changed",
  "session_title_changed",
  "status",
  "thinking_tokens",
  "ui_invalidate",
]);

const benignPostTerminalMessageTypes: ReadonlySet<string> = new Set([
  "auth_status",
  "prompt_suggestion",
  "rate_limit_event",
]);

/**
 * Turn-output frames that cannot legitimately arrive before `system/init`.
 * Passive/system/plugin frames before `init` are tolerated and ignored so new
 * CLI or plugin frames (e.g. `hook_started` or future system subtypes) never
 * crash healthy sessions.
 */
export function isClaudeTurnOutputFrame(message: SDKMessage): boolean {
  return (
    message.type === "stream_event" ||
    message.type === "assistant" ||
    message.type === "user" ||
    message.type === "result"
  );
}

/** Human- and log-friendly `type` or `type/subtype` tag for an SDK frame. */
export function formatClaudeFrameTag(message: SDKMessage): string {
  const subtype: unknown = Reflect.get(message, "subtype");
  return typeof subtype === "string" && subtype.length > 0
    ? `${message.type}/${subtype}`
    : message.type;
}

/**
 * Passive frames Claude may emit after `result` (while the live query waits
 * between turns) that carry no new turn or background-task state and therefore
 * do not invalidate warm query reuse.
 */
export function isClaudeBenignPostTerminalFrame(message: SDKMessage): boolean {
  if (benignPostTerminalMessageTypes.has(message.type)) return true;
  if (message.type !== "system") return false;
  const subtype: unknown = Reflect.get(message, "subtype");
  if (typeof subtype !== "string") return false;
  if (benignPostTerminalSystemSubtypes.has(subtype)) return true;
  if (subtype === "ui_panes") {
    const focus: unknown = Reflect.get(message, "focus_requested_id");
    return typeof focus !== "string" || focus.trim().length === 0;
  }
  return false;
}

/** Removes internal `[ede_diagnostic]` lines from a Claude `result.errors` array. */
export function stripEdeDiagnostics(errors: readonly unknown[]): string[] {
  return errors.filter(
    (entry): entry is string =>
      typeof entry === "string" &&
      entry.trim().length > 0 &&
      !entry.trimStart().startsWith(edeDiagnosticPrefix),
  );
}

/** Removes `[ede_diagnostic]` lines from a multi-line error string. */
export function stripEdeDiagnosticLines(text: string): string {
  return text
    .split(/\r?\n/u)
    .filter((line) => !line.trimStart().startsWith(edeDiagnosticPrefix))
    .join("\n")
    .trim();
}

export function isClaudeConversationNotFoundText(text: string): boolean {
  return conversationNotFoundPatterns.some((pattern) => pattern.test(text));
}

export function isClaudeConversationNotFoundResult(result: SDKResultMessage): boolean {
  if (result.subtype !== "success") {
    return result.errors.some(
      (entry) => typeof entry === "string" && isClaudeConversationNotFoundText(entry),
    );
  }
  return result.is_error && isClaudeConversationNotFoundText(result.result);
}

export function isClaudeRootRefusalText(text: string): boolean {
  return text.includes(CLAUDE_ROOT_REFUSAL_TEXT) || rootRefusalPattern.test(text);
}

export function claudeRootRefusalGuidance(): string {
  return "Claude Code refused Full access (--dangerously-skip-permissions) because it is running with root/sudo privileges. Switch this thread to Supervised or Auto-accept edits, or run Opensteer as a non-root user.";
}

export function isClaudeBypassPermissionsDisabledText(text: string): boolean {
  if (isClaudeRootRefusalText(text)) return false;
  return bypassDisabledPatterns.some((pattern) => pattern.test(text));
}

/** Parses an epoch-seconds `resetsAt` from Claude's `rate_limit_info` into ISO 8601. */
export function parseRateLimitResetAt(resetsAtSeconds: unknown): string | undefined {
  const resetMs = typeof resetsAtSeconds === "number" ? resetsAtSeconds * 1_000 : Number.NaN;
  return Number.isFinite(resetMs) && resetMs > 0 && resetMs < 8.64e15
    ? new Date(resetMs).toISOString()
    : undefined;
}

function durationMatchToIso(match: RegExpExecArray | null, nowMs: number): string | undefined {
  if (!match) return undefined;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const totalSeconds = hours * 3_600 + minutes * 60 + seconds;
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return undefined;
  const targetMs = nowMs + totalSeconds * 1_000;
  return targetMs < 8.64e15 ? new Date(targetMs).toISOString() : undefined;
}

/**
 * Extracts a gateway cooldown reset timestamp from Anthropic / gateway 429 or
 * 503-wrapping-429 error text (matching T3 Code's `gatewayCooldownResetAt`).
 */
export function parseGatewayCooldownResetAt(
  text: string,
  apiErrorStatus?: number,
  nowMs: number = Date.now(),
): { readonly resetAt: string; readonly wrapped429: boolean } | undefined {
  if (!text) return undefined;
  if (apiErrorStatus === 503 || text.startsWith("API Error: 503 ")) {
    const wrapped = durationMatchToIso(gateway503RateLimitPattern.exec(text), nowMs);
    if (wrapped) return { resetAt: wrapped, wrapped429: true };
  }
  if ((apiErrorStatus === 429 || apiErrorStatus === undefined) && text.startsWith("API Error:")) {
    const match = text.startsWith(gateway429CooldownPrefix)
      ? (gateway429CooldownDirectPattern.exec(text) ??
        gateway429CooldownLastErrorPattern.exec(text))
      : apiErrorStatus === 429
        ? genericResetAfterPattern.exec(text)
        : null;
    const resetAt = durationMatchToIso(match, nowMs);
    if (resetAt) return { resetAt, wrapped429: false };
  }
  return undefined;
}

/**
 * Extracts `rate_limit_info` from an assistant `rate_limit` error message's
 * `api_error_params` when Claude attaches structured limit metadata.
 */
export function extractAssistantRateLimitRejection(
  message: SDKMessage,
): { readonly resetAt?: string } | undefined {
  if (message.type !== "assistant" || message.error !== "rate_limit") return undefined;
  const params: unknown = Reflect.get(message, "api_error_params");
  if (!isRecord(params)) return undefined;
  const info = params.rate_limit_info;
  if (!isRecord(info) || info.status !== "rejected") return undefined;
  const resetAt = parseRateLimitResetAt(info.resetsAt);
  return resetAt ? { resetAt } : {};
}

export function claudeEchoedPromptUuids(message: SDKMessage): string[] {
  const plural: unknown = Reflect.get(message, "user_message_uuids");
  if (Array.isArray(plural)) {
    return plural.filter((entry): entry is string => typeof entry === "string");
  }
  const singular: unknown = Reflect.get(message, "user_message_uuid");
  return typeof singular === "string" ? [singular] : [];
}

/**
 * True when a `result` is an empty 0-turn `task-notification` acknowledgement
 * that carried no model turn and should not prematurely end an active user turn.
 */
export function isClaudeEmptyTaskNotificationResult(result: SDKResultMessage): boolean {
  return (
    result.origin?.kind === "task-notification" &&
    result.subtype === "success" &&
    !result.is_error &&
    result.num_turns === 0 &&
    result.result.trim().length === 0 &&
    result.terminal_reason === undefined &&
    (result.api_error_status ?? 0) < 400
  );
}

/** Scopes Claude Code's task list directory to the Opensteer thread unless overridden. */
export function claudeTaskListId(
  environment: Readonly<Record<string, string | undefined>>,
  threadId: string,
): string {
  return environment.CLAUDE_CODE_TASK_LIST_ID?.trim() || threadId;
}

/**
 * Suppresses the Agent SDK's benign `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning
 * emitted synchronously when `canUseTool` is paired with `allowedTools` or
 * `bypassPermissions`, without affecting any other process warnings.
 */
export function withoutClaudeCanUseToolShadowedWarning<T>(fn: () => T): T {
  const original = process.emitWarning;
  process.emitWarning = function (this: unknown, ...args: unknown[]) {
    const second = args[1];
    if (
      typeof second === "object" &&
      second !== null &&
      Reflect.get(second, "code") === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED"
    ) {
      return;
    }
    return Reflect.apply(original, this, args);
  } as typeof process.emitWarning;
  try {
    return fn();
  } finally {
    process.emitWarning = original;
  }
}
