import { harnessUsageLimitFailureCode } from "./models.js";

const signedOutFailureCodes = new Set([
  "authentication_failed",
  "authentication_required",
  "auth_required",
  "auth_expired",
  "cursor_authentication",
  "unauthenticated",
  "unauthorized",
  "token_expired",
  "session_expired",
  "not_signed_in",
]);

const signedOutMessagePattern =
  /(not signed in|not logged in|not authenticated|sign in to (?:use )?(?:claude|codex|cursor|grok|muse|antigravity|opencode|pi)\b|sign this opencode account in again|antigravity requires google authentication|authentication required|authentication_error|invalid api key|api key is invalid|no api key found|(?:needs|rejected) (?:an |the )?api key)/iu;

/**
 * Classifies an AI engine Run failure into a Home-originated auth ask (`signed-out`),
 * or `null` for usage limits and ordinary task/tool/network failures.
 *
 * Usage limits are transient capacity states handled via structured `usageLimitResetAt`
 * and `UsageLimitRecoveryService` rather than blocking `person.question` Requests.
 * Intentionally avoids generic phrases like `oauth expired` or `session expired` so a
 * plugin or website error reported inside a Run never opens an AI engine sign-in ask.
 */
export function classifyHomeAuthFailure(code: string, message: string): "signed-out" | null {
  if (code === harnessUsageLimitFailureCode) return null;
  const normalizedCode = code.trim().toLowerCase().replaceAll("-", "_");
  // A refused key needs replacement and a resend. A temporary service
  // failure can be retried. Neither should queue work behind a sign-in,
  // even when the provider's text mentions authentication.
  if (normalizedCode === "invalid_api_key" || /^api_error_5\d\d$/u.test(normalizedCode))
    return null;
  // Older ACP Runners replaced the refusal code at both session start and prompt time.
  if (
    signedOutFailureCodes.has(normalizedCode) ||
    signedOutMessagePattern.test(message) ||
    message.endsWith("Sign in to this agent in AI settings.") ||
    message.endsWith("Enter an API key in AI settings before starting this agent.")
  ) {
    return "signed-out";
  }
  return null;
}
