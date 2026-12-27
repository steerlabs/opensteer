/**
 * Why one client operation failed, expressed as data.
 *
 * Only the boundary that observed the failure knows whether retrying can help:
 * a deadline the client imposed, a transport that never reached the service,
 * or a service that answered with a refusal. That boundary classifies the
 * failure once, and the Deployment access state machine consumes the
 * classification instead of re-deriving intent from message text.
 */
export type ClientOperationClassification = "blocked" | "transient";

export type ClientFailureKind =
  | "cancelled"
  | "transport"
  | "session"
  | "rejection"
  | "service"
  | "protocol"
  | "local"
  | "unexpected";
export type ClientFailureProvenance = "transport" | "host" | "proxy" | "protocol" | "local";
export interface ClientFailure {
  readonly classification: ClientOperationClassification;
  readonly kind: ClientFailureKind;
  readonly provenance: ClientFailureProvenance;
  readonly code: string;
  readonly reason: string;
  readonly retryable: boolean;
  readonly outcomeUnknown?: true;
  /**
   * The Home's own sentence for what a company doesn't allow. Its reasons (`company-…`) name no
   * company and need no words here: every place that shows a failure says this one as it is.
   */
  readonly said?: string;
}
export interface ClientFailureOptions extends ErrorOptions {
  readonly code?: string;
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly kind?: ClientFailureKind;
  readonly provenance?: ClientFailureProvenance;
  /** Whether this boundary knows an effect may have happened without a usable reply. */
  readonly outcomeUnknown?: boolean;
}
export class ClientOperationError extends Error {
  readonly classification: ClientOperationClassification;
  readonly failure: ClientFailureOptions;
  constructor(
    message: string,
    classification: ClientOperationClassification,
    options: ClientFailureOptions = {},
  ) {
    super(message, options);
    this.name = "ClientOperationError";
    this.classification = classification;
    this.failure = options;
  }
}
export class CapabilityVerificationError extends ClientOperationError {
  readonly reason: string;
  constructor(
    verdict: "unreachable" | "superseded" | "client-too-old" | "host-too-old" | "identity-mismatch",
  ) {
    const retryable = verdict === "unreachable";
    super("Connection verification did not complete.", retryable ? "transient" : "blocked", {
      reason: verdict,
      code: "verification-failed",
      retryable,
      kind: verdict === "superseded" ? "cancelled" : retryable ? "transport" : "session",
      provenance: retryable ? "transport" : "protocol",
    });
    this.name = "CapabilityVerificationError";
    this.reason = verdict;
  }
}

/**
 * Lets a host process exit while a deadline is still outstanding.
 *
 * Node keeps its event loop alive for a pending timer and offers `unref` to
 * opt out; a browser and Hermes hand back an opaque handle with no such
 * notion. Every deadline in this package is cleared in a `finally`, so this
 * only decides whether an in-flight request delays a shutdown.
 */
export function unrefTimer(timer: unknown): void {
  if (typeof timer !== "object" || timer === null) return;
  const unref = (timer as { readonly unref?: () => void }).unref;
  if (typeof unref === "function") unref.call(timer);
}

/** The client deadline for one request, which a later attempt can still meet. */
export function clientTimeoutError(message: string): ClientOperationError {
  return new ClientOperationError(message, "transient", {
    kind: "transport",
    provenance: "transport",
    reason: "timed-out",
    retryable: true,
  });
}

/** Statuses the service itself reports as temporary rather than as a refusal. */
export function transientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function classifyClientFailure(error: unknown): ClientFailure {
  const observed = error instanceof ClientOperationError ? error.failure : {};
  const reason =
    observed.reason ?? stringField(error, "reason") ?? stringField(error, "code") ?? "unexpected";
  const code = observed.code ?? stringField(error, "code") ?? "unexpected";
  const status = readField(error, "status");
  const httpStatus = typeof status === "number" ? status : 0;
  const cancelled =
    stringField(error, "name") === "AbortError" ||
    reason === "cancelled" ||
    reason === "presence-cancelled" ||
    reason === "deployment-changed" ||
    reason === "superseded";
  const provenance =
    observed.provenance ??
    failureProvenance(
      reason,
      stringField(error, "provenance"),
      stringField(error, "code") !== null || httpStatus >= 400,
    );
  const retryable =
    !cancelled &&
    (observed.retryable ??
      booleanField(error, "retryable") ??
      (error instanceof ClientOperationError ? error.classification === "transient" : false));
  const kind: ClientFailureKind = cancelled
    ? "cancelled"
    : (observed.kind ??
      (provenance === "transport"
        ? "transport"
        : provenance === "proxy"
          ? "service"
          : provenance === "protocol"
            ? "protocol"
            : code === "unauthorized" ||
                [
                  "unsupported-version",
                  "api-version-mismatch",
                  "client-too-old",
                  "host-too-old",
                  "identity-mismatch",
                ].includes(reason)
              ? "session"
              : provenance === "host"
                ? code === "runner_offline" ||
                  (httpStatus >= 400 && transientHttpStatus(httpStatus)) ||
                  (httpStatus === 0 && (retryable || ["internal", "unavailable"].includes(code)))
                  ? "service"
                  : "rejection"
                : reason === "invalid-payload"
                  ? "local"
                  : "unexpected"));
  const outcomeUnknown =
    !cancelled &&
    (reason === "outcome-unknown" ||
      code === "outcome-unknown" ||
      (observed.outcomeUnknown ??
        ((provenance === "transport" &&
          (["transport-unreachable", "transport-timed-out"].includes(reason) ||
            (code === "timed-out" && reason === "timed-out"))) ||
          (kind === "service" &&
            httpStatus >= 500 &&
            ["internal", "unexpected"].includes(code) &&
            reason === code))));
  const said =
    kind === "rejection" && provenance === "host" && reason.startsWith("company-")
      ? stringField(error, "message")?.trim()
      : undefined;
  return {
    classification: retryable ? "transient" : "blocked",
    kind,
    provenance,
    code,
    reason,
    retryable,
    ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
    ...(said ? { said } : {}),
  };
}

/** The Host gave no usable transport answer, including a gateway answering for it. */
export function hostUnanswered(failure: ClientFailure): boolean {
  return (
    failure.kind === "transport" &&
    ["unreachable", "timed-out", "transport-unreachable", "transport-timed-out"].includes(
      failure.reason,
    )
  );
}

export function isMissingClientResource(failure: ClientFailure): boolean {
  return failure.provenance === "host" && ["not_found", "forbidden"].includes(failure.code);
}

export function clientEndpointUnavailable(failure: ClientFailure): boolean {
  return failure.kind === "transport" || ["runner_offline", "timeout"].includes(failure.code);
}

export function failureProvenance(
  reason: string,
  explicit?: string | null,
  host = true,
): ClientFailureProvenance {
  if (
    explicit === "transport" ||
    explicit === "host" ||
    explicit === "proxy" ||
    explicit === "protocol" ||
    explicit === "local"
  )
    return explicit;
  if (
    [
      "invalid-response",
      "unknown-method",
      "response-too-large",
      "transport-response-too-large",
    ].includes(reason)
  )
    return "protocol";
  if (reason.startsWith("transport-")) return "transport";
  if (reason === "proxy-unavailable") return "proxy";
  if (reason === "invalid-payload") return "local";
  return host ? "host" : "local";
}

function booleanField(value: unknown, field: string): boolean | null {
  const candidate = readField(value, field);
  return typeof candidate === "boolean" ? candidate : null;
}

function stringField(value: unknown, field: string): string | null {
  const candidate = readField(value, field);
  return typeof candidate === "string" ? candidate : null;
}

function readField(value: unknown, field: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as Record<string, unknown>)[field];
}
