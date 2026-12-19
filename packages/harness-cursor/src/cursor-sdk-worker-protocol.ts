import type {
  InteractionUpdate,
  McpServerConfig,
  ModelSelection as CursorSdkModelSelection,
  RunResult,
  SDKUserMessage,
  SettingSource,
  SteerAckOutcome,
} from "@cursor/sdk";

export type CursorSdkErrorKind = "AuthenticationError" | "ConfigurationError" | "CursorSdkError";

const cursorSdkErrorKindSymbol = Symbol.for("@opensteer/harness-cursor/sdkErrorKind");

export interface SerializedWorkerError {
  readonly cause?: SerializedWorkerError;
  readonly code?: string;
  readonly message: string;
  readonly name: string;
  readonly sdkErrorKind?: CursorSdkErrorKind;
  readonly servers?: readonly string[];
  readonly stack?: string;
  readonly status?: number;
}

export interface SerializedRunnerFailure {
  readonly cause: SerializedWorkerError;
  readonly method: string;
}

export interface SerializedRunResult {
  readonly durationMs?: number;
  readonly error?: SerializedWorkerError;
  readonly model?: string;
  readonly result?: string;
  readonly status: RunResult["status"];
}

export interface CursorWorkerAgentOptions {
  readonly apiKey?: string;
  readonly local?: {
    readonly autoReview?: boolean;
    readonly cwd?: string;
    readonly dirs?: readonly string[];
    readonly enableAgentRetries?: boolean;
    readonly sandboxOptions?: {
      readonly enabled: boolean;
    };
    readonly settingSources?: readonly SettingSource[];
  };
  readonly mode?: "agent" | "plan";
  readonly model?: CursorSdkModelSelection | string;
  readonly name?: string;
}

export interface CursorWorkerSendOptions {
  readonly idempotencyKey?: string;
  readonly local?: {
    readonly force?: boolean;
  };
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly mode?: "agent" | "plan";
  readonly model?: CursorSdkModelSelection | string;
}

export interface CursorBackgroundShellEvent {
  readonly command: string;
  readonly exitCode?: number;
  readonly id: string;
  readonly outputPath?: string;
  readonly pid?: number;
  readonly stopped?: boolean;
  readonly type: "started" | "ended";
}

export type CursorWorkerRequest =
  | {
      readonly agentId?: string;
      readonly id: string;
      readonly operation: "create" | "resume";
      readonly options: CursorWorkerAgentOptions;
      readonly providerSessionId: string;
      readonly storeCwd?: string;
      readonly threadId: string;
      readonly type: "open";
    }
  | {
      readonly id: string;
      readonly listenBackgroundShells?: boolean;
      readonly message: string | SDKUserMessage;
      readonly options?: CursorWorkerSendOptions;
      readonly resume?: boolean;
      readonly sessionId: string;
      readonly summarize?: boolean;
      readonly type: "send";
    }
  | {
      readonly id: string;
      readonly sendId: string;
      readonly text: string;
      readonly type: "steer";
    }
  | {
      readonly id: string;
      readonly sendId: string;
      readonly type: "cancel";
    }
  | {
      readonly id: string;
      readonly sessionId: string;
      readonly shellId: string;
      readonly type: "stopBackgroundShell";
    }
  | {
      readonly id: string;
      readonly sessionId: string;
      readonly type: "listMessages";
    }
  | {
      readonly id: string;
      readonly sessionId: string;
      readonly type: "readContextUsage";
    }
  | {
      readonly id: string;
      readonly runId?: string;
      readonly sessionId: string;
      readonly type: "runCheckpointed";
    }
  | {
      readonly id: string;
      readonly runId: string;
      readonly sessionId: string;
      readonly type: "rewindAfterRun";
    }
  | {
      readonly apiKey?: string;
      readonly cwd: string;
      readonly id: string;
      readonly model?: CursorSdkModelSelection | string;
      readonly prompt: string;
      readonly stateRoot: string;
      readonly type: "textGenerate";
    }
  | {
      readonly id: string;
      readonly textGenerateId: string;
      readonly type: "cancelTextGenerate";
    }
  | {
      readonly id: string;
      readonly sessionId: string;
      readonly type: "closeSession";
    }
  | {
      readonly id: string;
      readonly type: "close";
    };

export type CursorWorkerMessage =
  | {
      readonly error?: SerializedRunnerFailure;
      readonly id: string;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly type: "response";
    }
  | {
      readonly sendId: string;
      readonly type: "delta";
      readonly update: InteractionUpdate;
    }
  | {
      readonly phase: string;
      readonly sendId: string;
      readonly type: "startupPhase";
    }
  | {
      readonly event: CursorBackgroundShellEvent;
      readonly sessionId: string;
      readonly type: "backgroundShell";
    }
  | {
      readonly event: Record<string, unknown>;
      readonly providerSessionId: string;
      readonly sessionId?: string;
      readonly type: "protocolLog";
    }
  | {
      readonly error?: SerializedRunnerFailure;
      readonly ok: boolean;
      readonly result?: SerializedRunResult;
      readonly sendId: string;
      readonly type: "runDone";
    };

export class CursorAgentSdkRunnerError extends Error {
  readonly method: string;

  constructor(method: string, cause: unknown) {
    const reason = sdkErrorReason(cause);
    super(
      reason === undefined
        ? `Cursor Agent SDK ${method} failed.`
        : `Cursor Agent SDK ${method} failed: ${reason}`,
      { cause },
    );
    this.name = "CursorAgentSdkRunnerError";
    this.method = method;
  }
}

export function tagCursorSdkError<T extends Error>(error: T, kind: CursorSdkErrorKind): T {
  Reflect.set(error, cursorSdkErrorKindSymbol, kind);
  return error;
}

export function getCursorSdkErrorKind(error: unknown): CursorSdkErrorKind | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const tagged = Reflect.get(error, cursorSdkErrorKindSymbol);
  if (
    tagged === "AuthenticationError" ||
    tagged === "ConfigurationError" ||
    tagged === "CursorSdkError"
  ) {
    return tagged;
  }
  const name = Reflect.get(error, "name");
  if (name === "AuthenticationError" || name === "ConfigurationError") return name;
  if (
    name === "CursorSdkError" ||
    name === "CursorAgentError" ||
    name === "RateLimitError" ||
    name === "NetworkError" ||
    name === "AgentBusyError" ||
    name === "AgentNotFoundError"
  ) {
    return "CursorSdkError";
  }
  return undefined;
}

export function isCursorSdkError(error: unknown, kind: CursorSdkErrorKind): boolean {
  const actual = getCursorSdkErrorKind(error);
  if (actual === kind) return true;
  if (
    kind === "CursorSdkError" &&
    (actual === "AuthenticationError" || actual === "ConfigurationError")
  ) {
    return true;
  }
  return false;
}

const genericSdkErrorCodes = new Set(["", "error", "unknown"]);

export function sdkErrorReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return typeof error === "string" && error.trim().length > 0 ? error.trim() : undefined;
  }
  const message = error.message.trim();
  if (message.length === 0) return undefined;
  const code = Reflect.get(error, "code");
  const status = Reflect.get(error, "status");
  const suffixes = [
    ...(typeof code === "string" && !genericSdkErrorCodes.has(code) && !message.includes(code)
      ? [code]
      : []),
    ...(typeof status === "number" ? [`HTTP ${status}`] : []),
  ];
  return suffixes.length === 0 ? message : `${message} (${suffixes.join(", ")})`;
}

export function cursorSdkFailureMessage(error: CursorAgentSdkRunnerError): string {
  const reason = sdkErrorReason(error.cause);
  return reason === undefined
    ? error.message
    : `Cursor Agent SDK ${error.method} failed: ${reason}`;
}

const usageLimitCodePattern =
  /^(?:resource_exhausted|rate_limited(?:_changeable)?|\w*_usage_limit|\w*_rate_limit(?:_exceeded)?)$/iu;

export function isCursorUsageLimitError(error: unknown): boolean {
  const target = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  if (typeof target !== "object" || target === null) return false;
  const code = Reflect.get(target, "code");
  const name = Reflect.get(target, "name");
  const status = Reflect.get(target, "status");
  if (name === "RateLimitError" || status === 429) return true;
  if (typeof code === "string" && usageLimitCodePattern.test(code)) return true;
  const message = Reflect.get(target, "message");
  return (
    typeof message === "string" && /usage[ _]limit|rate[ _]limit|quota exceeded/iu.test(message)
  );
}

export function isCursorAuthenticationError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (isCursorSdkError(current, "AuthenticationError")) return true;
    const status = Reflect.get(current, "status");
    const code = Reflect.get(current, "code");
    const message = Reflect.get(current, "message");
    if (status === 401 || code === "unauthenticated") return true;
    if (
      typeof message === "string" &&
      /authentication required|api key is invalid|unauthori[sz]ed|not (?:signed|logged) in/iu.test(
        message,
      )
    ) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

export function blockedInlineMcpServers(error: unknown): readonly string[] {
  const seen = new Set<unknown>();
  let current: unknown = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const name = Reflect.get(current, "name");
    const servers = Reflect.get(current, "servers");
    if (name === "InlineMcpServersBlockedError" && Array.isArray(servers)) {
      return servers.flatMap((entry) => {
        if (typeof entry === "string" && entry.length > 0) return [entry];
        if (typeof entry === "object" && entry !== null) {
          const serverName = Reflect.get(entry, "name");
          return typeof serverName === "string" && serverName.length > 0 ? [serverName] : [];
        }
        return [];
      });
    }
    current = Reflect.get(current, "cause");
  }
  return [];
}

export function isCursorCancellationError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (Reflect.get(current, "name") === "AbortError") return true;
    current = Reflect.get(current, "cause");
  }
  return false;
}

export function isActiveRunConflict(error: unknown): boolean {
  const target = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  return target instanceof Error && /already has active run/iu.test(target.message);
}

export function isCursorAgentNotFoundError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const name = Reflect.get(current, "name");
    const code = Reflect.get(current, "code");
    const message = Reflect.get(current, "message");
    if (name === "AgentNotFoundError" || name === "UnknownAgentError" || code === "not_found") {
      return true;
    }
    if (
      typeof message === "string" &&
      /agent\s+\S+\s+not\s+found|no\s+such\s+agent|unknown\s+agent/iu.test(message)
    ) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

function safeGetProperty(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

function safeErrorString(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "[Unserializable error]";
  }
}

function serializeBlockedMcpServers(servers: unknown): readonly string[] | undefined {
  if (!Array.isArray(servers)) return undefined;
  const names = servers.flatMap((entry) => {
    if (typeof entry === "string" && entry.length > 0) return [entry];
    if (typeof entry === "object" && entry !== null) {
      const name = safeGetProperty(entry, "name");
      return typeof name === "string" && name.length > 0 ? [name] : [];
    }
    return [];
  });
  return names.length === 0 ? undefined : names;
}

export function serializeWorkerError(
  error: unknown,
  depth = 0,
  seen = new Set<unknown>(),
): SerializedWorkerError {
  if (typeof error === "object" && error !== null) {
    if (seen.has(error)) {
      return { message: "[Circular error cause]", name: "Error" };
    }
    seen.add(error);
    const name = safeGetProperty(error, "name");
    const message = safeGetProperty(error, "message");
    const stack = safeGetProperty(error, "stack");
    const code = safeGetProperty(error, "code");
    const status = safeGetProperty(error, "status");
    const servers = serializeBlockedMcpServers(safeGetProperty(error, "servers"));
    const cause = depth < 8 ? safeGetProperty(error, "cause") : undefined;
    let sdkErrorKind: CursorSdkErrorKind | undefined;
    try {
      sdkErrorKind = getCursorSdkErrorKind(error);
    } catch {
      sdkErrorKind = undefined;
    }
    return {
      message: typeof message === "string" ? message : safeErrorString(error),
      name: typeof name === "string" && name.length > 0 ? name : "Error",
      ...(typeof stack === "string" ? { stack } : {}),
      ...(typeof code === "string" ? { code } : {}),
      ...(typeof status === "number" ? { status } : {}),
      ...(sdkErrorKind === undefined ? {} : { sdkErrorKind }),
      ...(servers === undefined ? {} : { servers }),
      ...(cause === undefined ? {} : { cause: serializeWorkerError(cause, depth + 1, seen) }),
    };
  }
  return { message: safeErrorString(error), name: "Error" };
}

export function deserializeWorkerError(serialized: SerializedWorkerError): Error {
  const error = new Error(
    serialized.message,
    serialized.cause === undefined
      ? undefined
      : { cause: deserializeWorkerError(serialized.cause) },
  );
  error.name = serialized.name;
  if (serialized.stack !== undefined) error.stack = serialized.stack;
  if (serialized.code !== undefined) Reflect.set(error, "code", serialized.code);
  if (serialized.status !== undefined) Reflect.set(error, "status", serialized.status);
  if (serialized.sdkErrorKind !== undefined) tagCursorSdkError(error, serialized.sdkErrorKind);
  if (serialized.servers !== undefined) {
    Reflect.set(
      error,
      "servers",
      serialized.servers.map((name) => ({ name })),
    );
  }
  return error;
}

export function deserializeRunnerFailure(
  failure: SerializedRunnerFailure,
): CursorAgentSdkRunnerError {
  return new CursorAgentSdkRunnerError(failure.method, deserializeWorkerError(failure.cause));
}

export interface DeserializedRunResult {
  readonly durationMs?: number;
  readonly error?: Error;
  readonly model?: string;
  readonly result?: string;
  readonly status: RunResult["status"];
}

export function deserializeRunResult(serialized: SerializedRunResult): DeserializedRunResult {
  return {
    ...(serialized.durationMs === undefined ? {} : { durationMs: serialized.durationMs }),
    ...(serialized.error === undefined ? {} : { error: deserializeWorkerError(serialized.error) }),
    ...(serialized.model === undefined ? {} : { model: serialized.model }),
    ...(serialized.result === undefined ? {} : { result: serialized.result }),
    status: serialized.status,
  };
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
  }
  return value;
}

export function encodeWorkerFrame(frame: unknown): string {
  return `${JSON.stringify(frame, jsonReplacer)}\n`;
}

export function decodeWorkerFrame(line: string): unknown {
  return JSON.parse(line) as unknown;
}

const transportFailureLinePattern =
  /^Error: (?:RetriableError: (?!\[internal\]).+|ConnectError: \[(?:unavailable|aborted|deadline_exceeded)\].*)$/u;

function consumeTransportLine(
  state: { disqualified: boolean; failure: string | undefined },
  rawLine: string,
): void {
  if (state.disqualified) return;
  const line = rawLine.trimEnd();
  if (
    transportFailureLinePattern.test(line) ||
    line === "Something went wrong communicating with the server. Please try again."
  ) {
    state.failure = line;
    return;
  }
  if (line.trim() !== "" && !(state.failure && /^\s+at\s/u.test(line))) {
    state.disqualified = true;
    state.failure = undefined;
  }
}

/**
 * Detects Cursor SDK error strings that were emitted as assistant text rather
 * than a structured error result (matching T3 Code's `CursorTransportFailure`).
 */
export class CursorTransportFailure {
  #state: { disqualified: boolean; failure: string | undefined } = {
    disqualified: false,
    failure: undefined,
  };
  #line = "";

  push(chunk: string): void {
    const parts = chunk.split("\n");
    for (let index = 0; index < parts.length; index += 1) {
      if (this.#state.disqualified) return;
      const part = parts[index] ?? "";
      if (index > 0) {
        consumeTransportLine(this.#state, this.#line);
        this.#line = "";
      }
      if (this.#line.length + part.length > 4_096) {
        this.#state.disqualified = true;
        this.#state.failure = undefined;
        this.#line = "";
        return;
      }
      this.#line += part;
    }
  }

  get failure(): string | undefined {
    const snapshot = { ...this.#state };
    consumeTransportLine(snapshot, this.#line);
    return snapshot.failure;
  }
}

export function normalizeSteerOutcome(
  outcome: SteerAckOutcome | unknown,
): "delivered" | "queued" | "followup" {
  if (outcome === "complete_delivered") return "delivered";
  if (
    typeof outcome === "object" &&
    outcome !== null &&
    Reflect.get(outcome, "outcome") === "queued"
  ) {
    return "queued";
  }
  return "followup";
}
