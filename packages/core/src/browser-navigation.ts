import { z } from "zod";
import { BrowserSurfaceIdSchema, type TabId } from "./ids.js";

export const BrowserNavigationErrorKindSchema = z.enum([
  "dns",
  "offline",
  "timeout",
  "connection-refused",
  "tls",
  "blocked",
  "crashed",
  "unknown",
]);
export type BrowserNavigationErrorKind = z.infer<typeof BrowserNavigationErrorKindSchema>;

export const BrowserNavigationErrorSchema = z.strictObject({
  kind: BrowserNavigationErrorKindSchema,
  code: z.string().min(1).max(128),
  failedUrl: z.string().max(16_384),
  detail: z.string().max(1_000).optional(),
});
export const BrowserNavigationErrorViewSchema = z.object(BrowserNavigationErrorSchema.shape);
export type BrowserNavigationError = z.infer<typeof BrowserNavigationErrorSchema>;

export const BrowserTabResidencySchema = z.enum([
  "starting",
  "live",
  "retained",
  "sleeping",
  "discarded",
  "crashed",
]);
export type BrowserTabResidency = z.infer<typeof BrowserTabResidencySchema>;

export const BrowserSecurityStateSchema = z.enum(["https", "http", "local", "error"]);
export type BrowserSecurityState = z.infer<typeof BrowserSecurityStateSchema>;

export const browserHistoryMenuMaxEntries = 50;

export const BrowserHistoryItemSchema = z.strictObject({
  index: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  url: z.string().max(16_384),
  title: z.string().max(1_024),
});
export const BrowserHistoryItemViewSchema = z.object(BrowserHistoryItemSchema.shape);
export type BrowserHistoryItem = z.infer<typeof BrowserHistoryItemSchema>;

export const BrowserTabHistorySchema = z.strictObject({
  index: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  entries: z.array(BrowserHistoryItemSchema).max(browserHistoryMenuMaxEntries),
});
export const BrowserTabHistoryViewSchema = z.object({
  index: BrowserTabHistorySchema.shape.index,
  entries: z.array(BrowserHistoryItemViewSchema).max(browserHistoryMenuMaxEntries),
});
export type BrowserTabHistory = z.infer<typeof BrowserTabHistorySchema>;

export interface ClassifyNavigationErrorInput {
  readonly code?: number | string;
  readonly description?: string;
  readonly failedUrl: string;
  readonly platform?: "chromium" | "ios" | "android";
}

function classifyByChromiumNetErrorCode(code: number): BrowserNavigationErrorKind | null {
  if (code === -105 || code === -137 || (code <= -800 && code >= -899)) return "dns";
  if (code === -106 || code === -21 || code === -109) return "offline";
  if (code === -7 || code === -118) return "timeout";
  if (
    code === -100 ||
    code === -101 ||
    code === -102 ||
    code === -103 ||
    code === -104 ||
    code === -108 ||
    code === -324
  )
    return "connection-refused";
  if (
    (code <= -200 && code >= -218) ||
    code === -107 ||
    code === -113 ||
    code === -117 ||
    code === -125 ||
    code === -126 ||
    code === -148 ||
    code === -150 ||
    code === -153 ||
    code === -156 ||
    code === -159 ||
    code === -166 ||
    code === -177 ||
    code === -501
  )
    return "tls";
  if (
    code === -10 ||
    code === -20 ||
    code === -22 ||
    code === -27 ||
    code === -301 ||
    code === -311 ||
    code === -312
  )
    return "blocked";
  return null;
}

function classifyByIosCode(code: number): BrowserNavigationErrorKind | null {
  if (code === -1003 || code === -1006) return "dns";
  if (code === -1009 || code === -1018 || code === -1020) return "offline";
  if (code === -1001) return "timeout";
  if (code === -1004 || code === -1005) return "connection-refused";
  if ((code <= -1200 && code >= -1206) || code === -1022) return "tls";
  if (code === 101 || (code >= 103 && code <= 106)) return "blocked";
  if (code === 2) return "crashed";
  return null;
}

function classifyByAndroidCode(code: number): BrowserNavigationErrorKind | null {
  if (code === -2) return "dns";
  if (code === -8) return "timeout";
  if (code === -6) return "connection-refused";
  if (code === -11) return "tls";
  if (code === -10 || code === -16) return "blocked";
  return null;
}

function classifyByText(text: string): BrowserNavigationErrorKind | null {
  const upper = text.toUpperCase();
  if (
    upper.includes("ERR_INTERNET_DISCONNECTED") ||
    upper.includes("ERR_NETWORK_CHANGED") ||
    upper.includes("ERR_ADDRESS_UNREACHABLE") ||
    upper.includes("NSURLERRORNOTCONNECTEDTOINTERNET") ||
    upper.includes("NOT CONNECTED TO THE INTERNET") ||
    upper.includes("OFFLINE") ||
    upper.includes("NETWORK UNREACHABLE")
  )
    return "offline";
  if (
    upper.includes("ERR_TIMED_OUT") ||
    upper.includes("ERR_CONNECTION_TIMED_OUT") ||
    upper.includes("ERR_DNS_TIMED_OUT") ||
    upper.includes("ERROR_TIMEOUT") ||
    upper.includes("TIMED OUT") ||
    upper.includes("TIMEOUT")
  )
    return "timeout";
  if (
    upper.includes("ERR_NAME_NOT_RESOLVED") ||
    upper.includes("ERR_NAME_RESOLUTION_FAILED") ||
    upper.includes("ERR_DNS_") ||
    upper.includes("ERROR_HOST_LOOKUP") ||
    upper.includes("CANNOT FIND HOST") ||
    upper.includes("SERVER WITH THE SPECIFIED HOSTNAME COULD NOT BE FOUND") ||
    upper.includes("DNS")
  )
    return "dns";
  if (
    upper.includes("ERR_CERT_") ||
    upper.includes("ERR_SSL_") ||
    upper.includes("ERR_BAD_SSL_") ||
    upper.includes("ERR_INSECURE_RESPONSE") ||
    upper.includes("ERROR_FAILED_SSL_HANDSHAKE") ||
    upper.includes("SSL_UNTRUSTED") ||
    upper.includes("SSL_EXPIRED") ||
    upper.includes("SSL_IDMISMATCH") ||
    upper.includes("SSL_NOTYETVALID") ||
    upper.includes("SSL_DATE_INVALID") ||
    upper.includes("SSL_INVALID") ||
    upper.includes("CERTIFICATE") ||
    upper.includes("TLS") ||
    upper.includes("SSL")
  )
    return "tls";
  if (
    upper.includes("ERR_CONNECTION_REFUSED") ||
    upper.includes("ERR_CONNECTION_RESET") ||
    upper.includes("ERR_CONNECTION_CLOSED") ||
    upper.includes("ERR_CONNECTION_ABORTED") ||
    upper.includes("ERR_CONNECTION_FAILED") ||
    upper.includes("ERR_EMPTY_RESPONSE") ||
    upper.includes("ERROR_CONNECT") ||
    upper.includes("CONNECTION REFUSED") ||
    upper.includes("COULD NOT CONNECT TO THE SERVER") ||
    upper.includes("CANNOT CONNECT TO HOST")
  )
    return "connection-refused";
  if (
    upper.includes("ERR_BLOCKED_") ||
    upper.includes("ERR_UNSAFE_") ||
    upper.includes("ERR_DISALLOWED_URL_SCHEME") ||
    upper.includes("ERR_ACCESS_DENIED") ||
    upper.includes("ERROR_UNSAFE_RESOURCE") ||
    upper.includes("ERROR_UNSUPPORTED_SCHEME") ||
    upper.includes("BLOCKED") ||
    upper.includes("DISALLOWED")
  )
    return "blocked";
  if (
    upper.includes("RENDER_PROCESS_GONE") ||
    upper.includes("WEBCONTENTPROCESSTERMINATED") ||
    upper.includes("WEB CONTENT PROCESS TERMINATED") ||
    upper.includes("RENDERER_CRASHED") ||
    upper.includes("CRASHED") ||
    upper.includes("PROCESS TERMINATED") ||
    upper.includes("OOM")
  )
    return "crashed";
  return null;
}

/**
 * Normalizes Chromium/Electron, iOS WebKit (`NSURLErrorDomain` / `WKErrorDomain`), and Android
 * WebView navigation errors into one shared `BrowserNavigationError` contract.
 */
export function classifyNavigationError(
  input: ClassifyNavigationErrorInput,
): BrowserNavigationError {
  const rawCode = input.code;
  const description = input.description?.trim();
  let numericCode: number | undefined;
  if (typeof rawCode === "number" && Number.isFinite(rawCode)) numericCode = rawCode;
  else if (typeof rawCode === "string" && /^-?\d+$/u.test(rawCode.trim()))
    numericCode = Number.parseInt(rawCode.trim(), 10);

  let kind: BrowserNavigationErrorKind | null = null;
  // Text signals (e.g. `net::ERR_*`, `SSL_*`, crash tokens) are unambiguous across platforms,
  // including Android WebView where generic numeric codes accompany specific Chromium net errors.
  if (typeof rawCode === "string") kind = classifyByText(rawCode);
  if (!kind && description) kind = classifyByText(description);
  if (!kind && numericCode !== undefined) {
    if (input.platform === "ios") kind = classifyByIosCode(numericCode);
    else if (input.platform === "android") kind = classifyByAndroidCode(numericCode);
    else if (input.platform === "chromium") kind = classifyByChromiumNetErrorCode(numericCode);
    else {
      // Without an explicit platform, check unambiguous ranges (NSURLError -10xx/-12xx, Chromium net).
      kind =
        classifyByIosCode(numericCode) ??
        classifyByChromiumNetErrorCode(numericCode) ??
        classifyByAndroidCode(numericCode);
    }
  }
  const normalizedCode =
    rawCode !== undefined && String(rawCode).trim().length > 0
      ? String(rawCode).trim().slice(0, 128)
      : kind
        ? kind
        : "unknown";
  const detail = description && description.length > 0 ? description.slice(0, 1_000) : undefined;
  return {
    kind: kind ?? "unknown",
    code: normalizedCode,
    failedUrl: input.failedUrl.slice(0, 16_384),
    ...(detail ? { detail } : {}),
  };
}

/** Derives the address bar security indicator from a page's URL and navigation error state. */
export function deriveBrowserSecurityState(
  url: string,
  navigationError?: BrowserNavigationError | null,
): BrowserSecurityState {
  if (navigationError != null) return "error";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return "https";
    if (
      parsed.protocol === "about:" ||
      parsed.protocol === "chrome-extension:" ||
      parsed.protocol === "file:" ||
      parsed.protocol === "data:"
    )
      return "local";
    if (parsed.protocol === "chrome-error:") return "error";
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "[::1]" ||
        host === "::1" ||
        /^127(?:\.\d{1,3}){3}$/u.test(host)
      )
        return "local";
      return "http";
    }
    return "error";
  } catch {
    return "error";
  }
}

/** Creates a locally-owned browser tab/surface ID (`bsf_<uuid>`). */
export function createLocalTabId(): TabId {
  return BrowserSurfaceIdSchema.parse(`bsf_${globalThis.crypto.randomUUID()}`);
}
