import { isRecord } from "@opensteer/shared/isRecord";
import { harnessUsageLimitFailureCode } from "./models.js";

/** Both engines can wrap a provider's JSON between a status line and a request URL. */
export function providerErrorType(message: string): string | undefined {
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const body: unknown = JSON.parse(message.slice(start, end + 1));
    if (!isRecord(body)) return undefined;
    const error = isRecord(body.error) ? body.error : isRecord(body.detail) ? body.detail : body;
    return [error.code, error.type].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
  } catch {
    return undefined;
  }
}

/** A proxy can also say Forbidden. Only a provider account decision calls for another sign-in. */
export function accountAccessRefusal(message: string, type: string | undefined) {
  // Generic permission types only repeat the status. The provider can still name a reason.
  if (type && type !== "permission_error" && type !== "forbidden") {
    if (type === "oauth_org_not_allowed" || type === "deactivated_workspace") return "organization";
    if (type === "usage_not_included" || type === "subscription_expired") return "plan";
    return undefined;
  }
  if (
    /OAuth authentication is currently not allowed for this organization|your organization has disabled Claude subscription access/iu.test(
      message,
    )
  )
    return "organization";
  if (
    /\b(?:subscription|plan) (?:has )?(?:ended|expired|(?:does not|doesn['’]t) (?:include|support) (?:Claude Code|Codex))\b|to use Codex with your ChatGPT plan, upgrade/iu.test(
      message,
    )
  )
    return "plan";
  return undefined;
}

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
  if (
    normalizedCode === "invalid_api_key" ||
    normalizedCode === "api_error_403" ||
    /^api_error_5\d\d$/u.test(normalizedCode)
  )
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
