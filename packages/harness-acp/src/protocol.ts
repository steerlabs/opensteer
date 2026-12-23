import { RequestError } from "@agentclientprotocol/sdk";
import { OpensteerError } from "@opensteer/core";
import {
  noopProtocolLogger,
  type ProviderProtocolLogger,
  type SupervisedProcess,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { Writable } from "node:stream";
import { z } from "zod";
import type { AcpMcpOverAcpHandlers, AcpMcpServer } from "./mcp-bridge.js";
import type { AcpTerminalHandlers } from "./terminals.js";
import { parseAcpToolCall } from "./tool-calls.js";
import type {
  AcpClientCapabilities,
  AcpClientInfo,
  AcpElicitationContentValue,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpInspectionSnapshot,
  AcpPermissionRequest,
  AcpProtocolVersion,
  AcpResumePolicy,
  AcpSessionConfigOption,
  AcpSessionSnapshot,
  AcpToolCall,
} from "./types.js";

export type { AcpElicitationRequest } from "./types.js";
export type {
  AcpHttpMcpServer,
  AcpMcpServer,
  AcpOverAcpMcpServer,
  AcpStdioMcpServer,
} from "./mcp-bridge.js";

export interface AcpProtocolHandlers {
  readonly elicitation: (
    request: AcpElicitationRequest,
    signal: AbortSignal,
  ) => Promise<AcpElicitationResponse>;
  readonly mcp?: AcpMcpOverAcpHandlers;
  readonly permission: (
    request: AcpPermissionRequest,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly readTextFile: (
    path: string,
    line?: number | null,
    limit?: number | null,
  ) => Promise<string>;
  readonly terminal?: AcpTerminalHandlers;
  readonly update: (sessionId: string, update: unknown) => void;
}

export interface AcpSessionEnvironment {
  readonly additionalDirectories: readonly string[];
  readonly cwd: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly mcpServers: readonly AcpMcpServer[];
}

export interface AcpPromptResultError {
  readonly code?: number | string;
  readonly data?: unknown;
  readonly message: string;
}

export interface AcpPromptResult {
  readonly error?: AcpPromptResultError;
  readonly stopReason: string;
  readonly usage?: {
    readonly cachedInputTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens?: number;
  };
}

export type AcpPromptBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface AcpProtocolClient {
  readonly version: AcpProtocolVersion;
  requestExtension?(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  close(error?: unknown): void;
  initialize(options: {
    readonly capabilities: AcpClientCapabilities;
    readonly deadlineMs: number;
    readonly info: AcpClientInfo;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<AcpInspectionSnapshot>;
  authenticate(
    methodId: string,
    signal: AbortSignal,
    options?: { readonly timeoutMs?: number },
  ): Promise<void>;
  logout(signal: AbortSignal): Promise<void>;
  newSession(environment: AcpSessionEnvironment, signal: AbortSignal): Promise<AcpSessionSnapshot>;
  resumeSession(
    reference: string,
    environment: AcpSessionEnvironment,
    policy: AcpResumePolicy,
    signal: AbortSignal,
  ): Promise<AcpSessionSnapshot>;
  setMode(sessionId: string, modeId: string, signal: AbortSignal): Promise<void>;
  setModel(
    sessionId: string,
    modelId: string,
    metadata: Readonly<Record<string, unknown>> | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  setConfigOption(
    sessionId: string,
    option: {
      readonly id: string;
      readonly type: "boolean" | "select";
      readonly value: boolean | string;
    },
    signal: AbortSignal,
  ): Promise<readonly AcpSessionConfigOption[]>;
  prompt(
    sessionId: string,
    blocks: readonly AcpPromptBlock[],
    signal: AbortSignal,
    options?: {
      readonly onWritten?: () => void;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): Promise<AcpPromptResult>;
  cancel(sessionId: string, metadata?: Readonly<Record<string, unknown>>): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
}

const closeSessionDeadlineMs = 3_000;
const defaultSessionRpcTimeoutMs = 90_000;
const defaultConfigRpcTimeoutMs = 30_000;
const defaultMaxReadTextFileBytes = 8 * 1_024 * 1_024;

/**
 * Asks the engine to close a native session without letting a hung engine
 * hold shutdown open; the caller ends the process either way.
 */
export async function closeAcpSessionBestEffort(
  client: Pick<AcpProtocolClient, "closeSession">,
  sessionId: string,
): Promise<void> {
  await withTimeout(client.closeSession(sessionId), closeSessionDeadlineMs, {
    timeoutError: () =>
      new OpensteerError({ code: "timeout", message: "ACP session close timed out" }),
  }).catch(() => undefined);
}

/** Tolerates `result: null`, `undefined`, or `{}` from `session/set_model`. */
export const SetModelResponseSchema = z.looseObject({}).nullish();

const SessionConfigSelectEntrySchema = z.looseObject({
  description: z.string().nullish(),
  name: z.string(),
  value: z.string(),
});
const SessionConfigOptionSchema = z.looseObject({
  category: z.string().nullish(),
  configId: z.string().optional(),
  currentValue: z.union([z.boolean(), z.string()]),
  id: z.string().optional(),
  name: z.string(),
  options: z
    .array(
      z.union([
        SessionConfigSelectEntrySchema,
        z.looseObject({
          options: z.array(SessionConfigSelectEntrySchema),
        }),
      ]),
    )
    .optional(),
  type: z.enum(["boolean", "select"]),
});

const legacyModelState = z.object({
  availableModels: z.array(z.object({ modelId: z.string(), name: z.string() })),
  currentModelId: z.string(),
});

const sessionUpdateMethods = new Set([
  "session/update",
  "x.ai/session/update",
  "_x.ai/session/update",
  "x.ai/session_notification",
  "_x.ai/session_notification",
]);

const copilotSessionEventMethods = new Set([
  "github.com/copilot/sessionEvent",
  "_github.com/copilot/sessionEvent",
]);

export interface CreateAcpProtocolClientOptions {
  readonly configRpcTimeoutMs?: number;
  readonly handlers: AcpProtocolHandlers;
  /** When true, negotiates v1/v2 in-place on the same connection (including `-32602` fallback). */
  readonly negotiate?: boolean;
  readonly process: SupervisedProcess;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly rpcTimeoutMs?: number;
  readonly sessionLoadTimeoutMs?: number;
  readonly stdout?: AsyncIterable<Buffer>;
  readonly version: AcpProtocolVersion;
}

interface PendingOutgoingRequest {
  readonly cleanup: () => void;
  readonly method: string;
  readonly reject: (error: unknown) => void;
  readonly resolve: (result: unknown) => void;
}

export function isV2InitializeResponse(response: unknown): boolean {
  if (!isRecord(response)) return false;
  if (response.protocolVersion === 2) return true;
  if (response.protocolVersion === 1) return false;
  return "info" in response && !("agentInfo" in response);
}

/**
 * Single-connection negotiating ACP JSON-RPC 2.0 client supporting v1 and v2
 * wire encodings in-place, raw v2 `session/update` interception, legacy
 * elicitation methods, MCP-over-ACP, client terminals, and bounded RPC timeouts.
 */
export function createAcpProtocolClient(
  options: CreateAcpProtocolClientOptions,
): AcpProtocolClient {
  const { handlers, process } = options;
  const stdout: AsyncIterable<Buffer> = options.stdout ?? process.stdout;
  const logger = options.protocolLogger ?? noopProtocolLogger;
  const sessionRpcTimeoutMs = options.rpcTimeoutMs ?? defaultSessionRpcTimeoutMs;
  const sessionLoadTimeoutMs = options.sessionLoadTimeoutMs ?? sessionRpcTimeoutMs;
  const configRpcTimeoutMs =
    options.configRpcTimeoutMs ?? Math.min(sessionRpcTimeoutMs, defaultConfigRpcTimeoutMs);

  let activeVersion: AcpProtocolVersion = options.version;
  let closed = false;
  let closeError: unknown;
  let nextRequestId = 1;
  let writeChain: Promise<void> = Promise.resolve();

  const pendingRequests = new Map<number, PendingOutgoingRequest>();
  const incomingControllers = new Map<string | number, AbortController>();
  const v2Turns = new Map<
    string,
    {
      readonly promise: Promise<AcpPromptResult>;
      readonly reject: (error: unknown) => void;
      readonly resolve: (result: AcpPromptResult) => void;
    }
  >();

  const stdinSink = createStdinSink(process.child.stdin);

  const rejectAll = (error: unknown): void => {
    const failure = error ?? new Error("ACP connection closed");
    for (const entry of pendingRequests.values()) {
      entry.cleanup();
      entry.reject(failure);
    }
    pendingRequests.clear();
    for (const turn of v2Turns.values()) {
      turn.reject(failure);
    }
    v2Turns.clear();
    for (const controller of incomingControllers.values()) {
      controller.abort(failure);
    }
    incomingControllers.clear();
  };

  const close = (error?: unknown): void => {
    if (closed) return;
    closed = true;
    closeError = error ?? new Error("ACP connection closed");
    logger.logMeta("connection.close", error ? { error: errorSummary(error) } : undefined);
    rejectAll(closeError);
    stdinSink.dispose();
  };

  const enqueueWrite = (
    payload: Record<string, unknown>,
    onWritten?: () => void,
  ): Promise<void> => {
    if (closed) {
      return Promise.reject(closeError ?? new Error("ACP connection closed"));
    }
    const method = typeof payload.method === "string" ? payload.method : "response";
    logger.logOutgoing(method, payload);
    const bytes = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
    const task = writeChain.then(() => stdinSink.write(bytes, onWritten));
    writeChain = task.catch(() => undefined);
    return task;
  };

  const sendNotification = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> => {
    await enqueueWrite({ jsonrpc: "2.0", method, params });
  };

  const sendRequest = async (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    requestOptions?: {
      readonly onWritten?: () => void;
      readonly timeoutMs?: number;
    },
  ): Promise<unknown> => {
    if (closed) throw closeError ?? new Error("ACP connection closed");
    signal?.throwIfAborted();
    const id = nextRequestId++;
    const rawPromise = new Promise<unknown>((resolveRequest, rejectRequest) => {
      const onAbort = () => {
        const entry = pendingRequests.get(id);
        if (!entry) return;
        pendingRequests.delete(id);
        entry.cleanup();
        rejectRequest(signal?.reason ?? new Error(`ACP ${method} aborted`));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      pendingRequests.set(id, {
        cleanup,
        method,
        reject: rejectRequest,
        resolve: resolveRequest,
      });
      signal?.addEventListener("abort", onAbort, { once: true });

      void enqueueWrite({ id, jsonrpc: "2.0", method, params }, requestOptions?.onWritten).catch(
        (writeError) => {
          const entry = pendingRequests.get(id);
          if (!entry) return;
          pendingRequests.delete(id);
          entry.cleanup();
          rejectRequest(writeError);
        },
      );
    });

    const timeoutMs = requestOptions?.timeoutMs;
    if (timeoutMs === undefined || timeoutMs <= 0) return rawPromise;
    return withTimeout(rawPromise, timeoutMs, {
      ...(signal ? { signal } : {}),
      timeoutError: () => {
        const entry = pendingRequests.get(id);
        if (entry) {
          pendingRequests.delete(id);
          entry.cleanup();
        }
        return new OpensteerError({
          code: "timeout",
          message: `ACP ${method} timed out`,
          retryable: true,
        });
      },
    });
  };

  const replySuccess = (id: string | number, result: unknown): void => {
    void enqueueWrite({ id, jsonrpc: "2.0", result: result ?? {} }).catch(() => undefined);
  };

  const replyError = (id: string | number, error: unknown): void => {
    const rpcError = toJsonRpcErrorObject(error);
    void enqueueWrite({ error: rpcError, id, jsonrpc: "2.0" }).catch(() => undefined);
  };

  const handleIncomingRequest = (id: string | number, method: string, params: unknown): void => {
    const controller = new AbortController();
    incomingControllers.set(id, controller);
    const dispatch = async (): Promise<unknown> => {
      const record = objectOrEmpty(params);
      switch (method) {
        case "session/request_permission": {
          const request = parsePermissionRequest(record);
          const optionId = await handlers.permission(request, controller.signal);
          return {
            outcome:
              optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
          };
        }
        case "fs/read_text_file": {
          if (typeof record.path !== "string") {
            throw new RequestError(-32602, "fs/read_text_file requires a string path");
          }
          const line =
            typeof record.line === "number" || record.line === null ? record.line : undefined;
          const limit =
            typeof record.limit === "number" || record.limit === null ? record.limit : undefined;
          const content = await handlers.readTextFile(record.path, line, limit);
          return { content };
        }
        case "fs/write_text_file":
          throw new OpensteerError({ code: "forbidden", message: "ACP file writes are disabled" });
        case "elicitation/create": {
          const response = await handlers.elicitation(
            parseElicitationRequest(record),
            controller.signal,
          );
          return sanitizeElicitationResponse(response);
        }
        case "session/elicitation":
        case "_session/elicitation": {
          const response = await handlers.elicitation(
            parseElicitationRequest(record),
            controller.signal,
          );
          return { action: sanitizeElicitationResponse(response) };
        }
        case "mcp/connect": {
          if (!handlers.mcp) {
            throw new RequestError(-32601, `Method not found: ${method}`);
          }
          if (typeof record.serverId !== "string" || !record.serverId) {
            throw new RequestError(-32602, "mcp/connect requires a serverId");
          }
          return handlers.mcp.connect({ serverId: record.serverId });
        }
        case "mcp/message": {
          if (!handlers.mcp) {
            throw new RequestError(-32601, `Method not found: ${method}`);
          }
          if (typeof record.connectionId !== "string" || typeof record.method !== "string") {
            throw new RequestError(-32602, "mcp/message requires connectionId and method");
          }
          return handlers.mcp.message({
            connectionId: record.connectionId,
            method: record.method,
            ...("params" in record ? { params: record.params } : {}),
          });
        }
        case "mcp/disconnect": {
          if (!handlers.mcp) {
            throw new RequestError(-32601, `Method not found: ${method}`);
          }
          if (typeof record.connectionId !== "string") {
            throw new RequestError(-32602, "mcp/disconnect requires a connectionId");
          }
          return handlers.mcp.disconnect({ connectionId: record.connectionId });
        }
        case "terminal/create": {
          if (!handlers.terminal) {
            throw new RequestError(-32601, `Method not found: ${method}`);
          }
          if (typeof record.sessionId !== "string" || typeof record.command !== "string") {
            throw new RequestError(-32602, "terminal/create requires sessionId and command");
          }
          const args = Array.isArray(record.args)
            ? record.args.filter((entry): entry is string => typeof entry === "string")
            : undefined;
          const env = Array.isArray(record.env)
            ? record.env.flatMap((entry) =>
                isRecord(entry) && typeof entry.name === "string" && typeof entry.value === "string"
                  ? [{ name: entry.name, value: entry.value }]
                  : [],
              )
            : undefined;
          return handlers.terminal.create({
            ...(args ? { args } : {}),
            command: record.command,
            ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
            ...(env ? { env } : {}),
            ...(typeof record.outputByteLimit === "number"
              ? { outputByteLimit: record.outputByteLimit }
              : {}),
            sessionId: record.sessionId,
          });
        }
        case "terminal/output":
        case "terminal/wait_for_exit":
        case "terminal/kill":
        case "terminal/release": {
          if (!handlers.terminal) {
            throw new RequestError(-32601, `Method not found: ${method}`);
          }
          if (typeof record.sessionId !== "string" || typeof record.terminalId !== "string") {
            throw new RequestError(-32602, `${method} requires sessionId and terminalId`);
          }
          const ref = { sessionId: record.sessionId, terminalId: record.terminalId };
          if (method === "terminal/output") return handlers.terminal.output(ref);
          if (method === "terminal/wait_for_exit") return handlers.terminal.waitForExit(ref);
          if (method === "terminal/kill") return handlers.terminal.kill(ref);
          return handlers.terminal.release(ref);
        }
        default:
          throw new RequestError(-32601, `Method not found: ${method}`);
      }
    };

    void dispatch()
      .then(
        (result) => {
          if (!closed) replySuccess(id, result);
        },
        (error) => {
          if (!closed) replyError(id, error);
        },
      )
      .finally(() => {
        incomingControllers.delete(id);
      });
  };

  const handleIncomingNotification = (method: string, params: unknown): void => {
    if (copilotSessionEventMethods.has(method)) {
      if (isRecord(params) && typeof params.sessionId === "string") {
        handlers.update(params.sessionId, {
          event: params,
          sessionUpdate: "github.com/copilot/sessionEvent",
        });
      }
      return;
    }

    if (sessionUpdateMethods.has(method)) {
      if (!isRecord(params) || typeof params.sessionId !== "string" || !("update" in params)) {
        logger.logIncoming("session/update.ignored", params);
        return;
      }
      const sessionId = params.sessionId;
      const update = normalizeRawSessionUpdate(params.update, activeVersion);
      handlers.update(sessionId, update);
      if (activeVersion === 2) {
        const idle = parseV2IdleState(update);
        const turn = idle ? v2Turns.get(sessionId) : undefined;
        if (turn && idle) {
          v2Turns.delete(sessionId);
          turn.resolve(idle);
        }
      }
      return;
    }

    if (method === "mcp/message" && handlers.mcp && isRecord(params)) {
      if (typeof params.connectionId === "string" && typeof params.method === "string") {
        void handlers.mcp
          .notification({
            connectionId: params.connectionId,
            method: params.method,
            ...("params" in params ? { params: params.params } : {}),
          })
          .catch(() => undefined);
      }
      return;
    }

    if (method === "$/cancel_request" && isRecord(params)) {
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        incomingControllers.get(requestId)?.abort(new Error("ACP request cancelled by agent"));
      }
    }
  };

  const handleMessage = (message: unknown): void => {
    if (!isRecord(message)) return;
    const method = typeof message.method === "string" ? message.method : undefined;
    const hasId =
      "id" in message && (typeof message.id === "number" || typeof message.id === "string");

    if (method !== undefined) {
      logger.logIncoming(method, message);
      if (hasId) {
        handleIncomingRequest(message.id as string | number, method, message.params);
      } else {
        handleIncomingNotification(method, message.params);
      }
      return;
    }

    if (hasId) {
      const id = Number(message.id);
      const entry = pendingRequests.get(id);
      logger.logIncoming(entry ? `${entry.method}.response` : "response.unknown", message);
      if (!entry) return;
      pendingRequests.delete(id);
      entry.cleanup();
      if ("error" in message && message.error != null) {
        const err = isRecord(message.error) ? message.error : {};
        const code = typeof err.code === "number" && Number.isInteger(err.code) ? err.code : -32603;
        const text =
          typeof err.message === "string" && err.message.length > 0
            ? err.message
            : `ACP ${entry.method} failed (${code})`;
        entry.reject(new RequestError(code, text, err.data));
      } else {
        entry.resolve(message.result);
      }
    }
  };

  const dispatchLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      logger.logIncoming("decode_failed", trimmed.slice(0, 512));
      return;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) handleMessage(item);
    } else {
      handleMessage(parsed);
    }
  };

  void (async () => {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";
    try {
      for await (const chunk of stdout) {
        if (closed) break;
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        if (!text) continue;
        buffer += text;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          dispatchLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      }
      const trailing = decoder.decode();
      if (trailing) buffer += trailing;
      if (!closed && buffer.trim()) dispatchLine(buffer);
      if (!closed) close(new Error("ACP stdout closed"));
    } catch (error) {
      if (!closed) close(error);
    }
  })();

  const buildInitializeParams = (
    targetVersion: AcpProtocolVersion,
    capabilities: AcpClientCapabilities,
    info: AcpClientInfo,
    metadata: Readonly<Record<string, unknown>> | undefined,
    negotiating: boolean,
  ): Record<string, unknown> => {
    if (targetVersion === 2) {
      return {
        capabilities: v2Capabilities(capabilities),
        info,
        protocolVersion: 2,
        ...(negotiating
          ? {
              clientCapabilities: v1Capabilities(capabilities),
              clientInfo: info,
            }
          : {}),
        ...(metadata ? { _meta: { ...metadata } } : {}),
      };
    }
    return {
      clientCapabilities: v1Capabilities(capabilities),
      clientInfo: info,
      protocolVersion: 1,
      ...(metadata ? { _meta: { ...metadata } } : {}),
    };
  };

  return {
    get version() {
      return activeVersion;
    },
    requestExtension: (method, params, signal) =>
      sendRequest(method, params, signal, { timeoutMs: configRpcTimeoutMs }),
    close,
    initialize: async (initOptions) => {
      const startedAt = Date.now();
      const remainingDeadline = () =>
        Math.max(1, initOptions.deadlineMs - (Date.now() - startedAt));
      const firstVersion = activeVersion;
      const attempt = (targetVersion: AcpProtocolVersion, negotiating: boolean) =>
        withTimeout(
          sendRequest(
            "initialize",
            buildInitializeParams(
              targetVersion,
              initOptions.capabilities,
              initOptions.info,
              initOptions.metadata,
              negotiating,
            ),
            initOptions.signal,
          ),
          remainingDeadline(),
          {
            signal: initOptions.signal,
            timeoutError: () =>
              new OpensteerError({ code: "timeout", message: "ACP initialize timed out" }),
          },
        );

      let response: unknown;
      try {
        response = await attempt(firstVersion, firstVersion === 2);
      } catch (error) {
        if (
          options.negotiate === true &&
          !closed &&
          !initOptions.signal.aborted &&
          isRecoverableVersionNegotiationError(error)
        ) {
          const fallbackVersion: AcpProtocolVersion = firstVersion === 2 ? 1 : 2;
          response = await attempt(fallbackVersion, false);
        } else {
          throw error;
        }
      }

      const isV2 = isV2InitializeResponse(response);
      activeVersion = isV2 ? 2 : 1;
      return normalizeInitializeSnapshot(response, isV2);
    },
    authenticate: async (methodId, signal, authOptions) => {
      const method = activeVersion === 2 ? "auth/login" : "authenticate";
      await sendRequest(method, { methodId }, signal, {
        timeoutMs: authOptions?.timeoutMs ?? sessionRpcTimeoutMs,
      });
    },
    logout: async (signal) => {
      const method = activeVersion === 2 ? "auth/logout" : "logout";
      await sendRequest(method, {}, signal, { timeoutMs: configRpcTimeoutMs });
    },
    newSession: async (environment, signal) => {
      const payload = activeVersion === 2 ? v2Environment(environment) : v1Environment(environment);
      const response = await sendRequest("session/new", payload, signal, {
        timeoutMs: sessionRpcTimeoutMs,
      });
      return activeVersion === 2
        ? v2Snapshot(sessionIdFromResponse(response), response)
        : v1Snapshot(response);
    },
    resumeSession: async (reference, environment, policy, signal) => {
      if (activeVersion === 2) {
        const response = await sendRequest(
          "session/resume",
          {
            ...v2Environment(environment),
            ...(policy.method === "load" ? { replayFrom: { type: "start" } } : {}),
            sessionId: reference,
          },
          signal,
          { timeoutMs: sessionLoadTimeoutMs },
        );
        return v2Snapshot(reference, response);
      }
      const method = policy.method === "load" ? "session/load" : "session/resume";
      const response = await sendRequest(
        method,
        { ...v1Environment(environment), sessionId: reference },
        signal,
        { timeoutMs: sessionLoadTimeoutMs },
      );
      return v1Snapshot({ ...objectOrEmpty(response), sessionId: reference });
    },
    setMode: async (sessionId, modeId, signal) => {
      if (activeVersion === 2) {
        await sendRequest(
          "session/set_config_option",
          { configId: "mode", sessionId, type: "id", value: modeId },
          signal,
          { timeoutMs: configRpcTimeoutMs },
        );
        return;
      }
      await sendRequest("session/set_mode", { modeId, sessionId }, signal, {
        timeoutMs: configRpcTimeoutMs,
      });
    },
    setModel: async (sessionId, modelId, metadata, signal) => {
      if (activeVersion === 2) {
        await sendRequest(
          "session/set_config_option",
          { configId: "model", sessionId, type: "id", value: modelId },
          signal,
          { timeoutMs: configRpcTimeoutMs },
        );
        return;
      }
      const response = await sendRequest(
        "session/set_model",
        {
          modelId,
          sessionId,
          ...(metadata ? { _meta: { ...metadata } } : {}),
        },
        signal,
        { timeoutMs: configRpcTimeoutMs },
      );
      SetModelResponseSchema.parse(response);
    },
    setConfigOption: async (sessionId, option, signal) => {
      const payload =
        activeVersion === 2
          ? option.type === "boolean"
            ? { configId: option.id, sessionId, type: "boolean", value: Boolean(option.value) }
            : { configId: option.id, sessionId, type: "id", value: String(option.value) }
          : option.type === "boolean"
            ? { configId: option.id, sessionId, type: "boolean", value: Boolean(option.value) }
            : { configId: option.id, sessionId, value: String(option.value) };
      const response = await sendRequest("session/set_config_option", payload, signal, {
        timeoutMs: configRpcTimeoutMs,
      });
      const record = objectOrEmpty(response);
      return sessionOptions(Array.isArray(record.configOptions) ? record.configOptions : []);
    },
    prompt: async (sessionId, blocks, signal, promptOptions) => {
      if (activeVersion === 1) {
        const response = await sendRequest(
          "session/prompt",
          {
            prompt: blocks.map(encodeBlock),
            sessionId,
            ...(promptOptions?.metadata ? { _meta: { ...promptOptions.metadata } } : {}),
          },
          signal,
          promptOptions?.onWritten ? { onWritten: promptOptions.onWritten } : undefined,
        );
        const record = objectOrEmpty(response);
        const usage = parseUsage(record.usage);
        const error = parsePromptError(record.error);
        return {
          stopReason: typeof record.stopReason === "string" ? record.stopReason : "end_turn",
          ...(usage ? { usage } : {}),
          ...(error ? { error } : {}),
        };
      }
      if (v2Turns.has(sessionId)) {
        throw new OpensteerError({
          code: "conflict",
          message: "ACP session already has an active prompt",
        });
      }
      const turn = Promise.withResolvers<AcpPromptResult>();
      v2Turns.set(sessionId, turn);
      const onAbort = () => {
        if (v2Turns.get(sessionId) === turn) {
          v2Turns.delete(sessionId);
        }
        turn.reject(signal.reason ?? new Error("ACP prompt aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const request = sendRequest(
          "session/prompt",
          {
            prompt: blocks.map(encodeBlock),
            sessionId,
            ...(promptOptions?.metadata ? { _meta: { ...promptOptions.metadata } } : {}),
          },
          signal,
          promptOptions?.onWritten ? { onWritten: promptOptions.onWritten } : undefined,
        );
        const [, settled] = await Promise.all([request, turn.promise]);
        return settled;
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (v2Turns.get(sessionId) === turn) v2Turns.delete(sessionId);
      }
    },
    cancel: (sessionId, metadata) =>
      sendNotification("session/cancel", {
        sessionId,
        ...(metadata ? { _meta: { ...metadata } } : {}),
      }),
    closeSession: async (sessionId) => {
      await sendRequest("session/close", { sessionId });
    },
  };
}

function isRecoverableVersionNegotiationError(error: unknown): boolean {
  if (!isRecord(error) || typeof error.code !== "number") return false;
  if (error.code === -32000) return false;
  return error.code === -32602 || error.code === -32600 || error.code === -32601;
}

function normalizeInitializeSnapshot(response: unknown, isV2: boolean): AcpInspectionSnapshot {
  const record = objectOrEmpty(response);
  if (isV2) {
    const rawCaps = objectOrEmpty(record.capabilities);
    const session = isRecord(rawCaps.session) ? rawCaps.session : undefined;
    const prompt = isRecord(session?.prompt) ? session.prompt : undefined;
    const mcp = isRecord(session?.mcp) ? session.mcp : undefined;
    const authMethods = Array.isArray(record.authMethods)
      ? record.authMethods.flatMap((entry) => parseAuthMethod(entry, true))
      : [];
    const agentCapabilities: Record<string, unknown> = {
      ...rawCaps,
      loadSession: session != null,
      mcpCapabilities: {
        acp: mcp?.acp != null && mcp.acp !== false,
        http: mcp?.http != null && mcp.http !== false,
        stdio: mcp?.stdio != null && mcp.stdio !== false,
      },
      promptCapabilities: {
        audio: prompt?.audio != null && prompt.audio !== false,
        embeddedContext: prompt?.embeddedContext != null && prompt.embeddedContext !== false,
        image: prompt?.image != null && prompt.image !== false,
      },
      ...(session != null
        ? {
            sessionCapabilities: {
              close: {},
              list: {},
              resume: {},
              ...(session.additionalDirectories != null ? { additionalDirectories: {} } : {}),
              ...(session.delete != null ? { delete: {} } : {}),
              ...(session.fork != null ? { fork: {} } : {}),
            },
          }
        : {}),
      ...(authMethods.length > 0 ? { auth: { logout: {} } } : {}),
    };
    const info = parseAgentInfo(record.info);
    return {
      agentCapabilities,
      ...(info ? { agentInfo: info } : {}),
      authMethods,
      metadata: objectOrEmpty(record._meta),
      protocolVersion: typeof record.protocolVersion === "number" ? record.protocolVersion : 2,
    };
  }

  const info = parseAgentInfo(record.agentInfo);
  const authMethods = Array.isArray(record.authMethods)
    ? record.authMethods.flatMap((entry) => parseAuthMethod(entry, false))
    : [];
  return {
    agentCapabilities: objectOrEmpty(record.agentCapabilities),
    ...(info ? { agentInfo: info } : {}),
    authMethods,
    metadata: objectOrEmpty(record._meta),
    protocolVersion: typeof record.protocolVersion === "number" ? record.protocolVersion : 1,
  };
}

function parseAgentInfo(
  value: unknown,
): { readonly name: string; readonly version: string } | undefined {
  if (!isRecord(value) || typeof value.name !== "string") return undefined;
  return {
    name: value.name,
    version: typeof value.version === "string" ? value.version : "",
  };
}

function parseAuthMethod(
  entry: unknown,
  isV2: boolean,
): readonly AcpInspectionSnapshot["authMethods"][number][] {
  if (!isRecord(entry)) return [];
  const id = isV2
    ? typeof entry.methodId === "string"
      ? entry.methodId
      : typeof entry.id === "string"
        ? entry.id
        : undefined
    : typeof entry.id === "string"
      ? entry.id
      : typeof entry.methodId === "string"
        ? entry.methodId
        : undefined;
  if (!id || typeof entry.name !== "string") return [];
  const type = entry.type;
  const environment = type === "env_var" || isRecord(objectOrEmpty(entry._meta)["api-key"]);
  return [
    {
      id,
      name: entry.name,
      ...(type === "terminal" ? { terminal: true as const } : {}),
      ...(environment ? { environment: true as const } : {}),
    },
  ];
}

function normalizeRawSessionUpdate(update: unknown, version: AcpProtocolVersion): unknown {
  if (!isRecord(update) || typeof update.sessionUpdate !== "string") {
    return { raw: update, sessionUpdate: "_unknown" };
  }
  if (
    version === 1 &&
    (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
    update.name === null
  ) {
    const { name: _omitted, ...rest } = update;
    return rest;
  }
  return update;
}

function parseV2IdleState(update: unknown): AcpPromptResult | undefined {
  if (!isRecord(update) || update.sessionUpdate !== "state_update" || update.state !== "idle") {
    return undefined;
  }
  const usage = parseUsage(update.usage);
  const error = parsePromptError(update.error);
  return {
    stopReason: typeof update.stopReason === "string" ? update.stopReason : "end_turn",
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {}),
  };
}

function parsePromptError(value: unknown): AcpPromptResultError | undefined {
  if (typeof value === "string" && value.trim()) return { message: value };
  if (!isRecord(value)) return undefined;
  const message =
    typeof value.message === "string" && value.message.trim().length > 0
      ? value.message
      : undefined;
  if (!message) return undefined;
  const code =
    typeof value.code === "number" || typeof value.code === "string" ? value.code : undefined;
  return {
    ...(code !== undefined ? { code } : {}),
    ...(value.data !== undefined ? { data: value.data } : {}),
    message,
  };
}

function parseUsage(value: unknown): AcpPromptResult["usage"] | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = numberValue(value.inputTokens);
  const outputTokens = numberValue(value.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedInputTokens = numberValue(value.cachedReadTokens);
  const cacheWriteTokens = numberValue(value.cachedWriteTokens);
  const reasoningTokens = numberValue(value.thoughtTokens);
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Wraps a Node `Writable` child stdin stream so each write settles only when
 * `stdin.write(chunk, callback)` invokes its callback (or errors/closes).
 * When `onWritten` is provided, it fires synchronously inside the successful
 * `stdin.write` callback so an immediate stdout response cannot race ahead of
 * the prompt-written fence.
 */
function createStdinSink(stdin: Writable): {
  readonly dispose: () => void;
  readonly write: (chunk: Uint8Array, onWritten?: () => void) => Promise<void>;
} {
  let streamError: unknown;
  let hasStreamError = false;
  const onError = (error: unknown) => {
    if (!hasStreamError) {
      hasStreamError = true;
      streamError = error;
    }
  };
  stdin.on("error", onError);
  return {
    dispose() {
      stdin.off("error", onError);
    },
    write(chunk, onWritten) {
      if (hasStreamError) return Promise.reject(streamError);
      if (stdin.destroyed || stdin.writableEnded) {
        return Promise.reject(stdin.errored ?? new Error("ACP stdin is closed"));
      }
      return new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false;
        const finish = (error?: Error | null) => {
          if (settled) return;
          settled = true;
          stdin.off("error", onWriteError);
          stdin.off("close", onClose);
          if (error) {
            rejectWrite(error);
          } else {
            onWritten?.();
            resolveWrite();
          }
        };
        const onWriteError = (error: Error) => finish(error);
        const onClose = () => finish(stdin.errored ?? new Error("ACP stdin closed during write"));
        stdin.once("error", onWriteError);
        stdin.once("close", onClose);
        try {
          stdin.write(chunk, (error) => finish(error));
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
  };
}

function sharedCapabilities(capabilities: AcpClientCapabilities): Record<string, unknown> {
  const elicitation = {
    ...(capabilities.elicitation ? { form: {} } : {}),
    ...(capabilities.urlElicitation ? { url: {} } : {}),
  };
  return {
    ...(capabilities.metadata ? { _meta: { ...capabilities.metadata } } : {}),
    ...(capabilities.elicitation || capabilities.urlElicitation ? { elicitation } : {}),
  };
}

function v1Capabilities(capabilities: AcpClientCapabilities): Record<string, unknown> {
  return {
    ...(capabilities.fileSystem === "read-only"
      ? { fs: { readTextFile: true, writeTextFile: false } }
      : {}),
    session: { configOptions: { boolean: {} } },
    terminal: capabilities.terminal,
    ...sharedCapabilities(capabilities),
  };
}

function v2Capabilities(capabilities: AcpClientCapabilities): Record<string, unknown> {
  return {
    ...(capabilities.fileSystem === "read-only"
      ? { fs: { readTextFile: {}, writeTextFile: false } }
      : {}),
    ...(capabilities.terminal ? { terminal: {} } : {}),
    ...sharedCapabilities(capabilities),
  };
}

function serializeMcpServerV1(server: AcpMcpServer): Record<string, unknown> {
  if (server.type === "http") {
    return {
      headers: [...server.headers],
      name: server.name,
      type: "http",
      url: server.url,
    };
  }
  if (server.type === "acp") {
    return {
      name: server.name,
      serverId: server.serverId,
      type: "acp",
    };
  }
  return {
    args: [...server.args],
    command: server.command,
    env: [...server.env],
    name: server.name,
  };
}

function serializeMcpServerV2(server: AcpMcpServer): Record<string, unknown> {
  if (server.type === "http") {
    return {
      headers: [...server.headers],
      name: server.name,
      type: "http",
      url: server.url,
    };
  }
  if (server.type === "acp") {
    return {
      name: server.name,
      serverId: server.serverId,
      type: "acp",
    };
  }
  return {
    args: [...server.args],
    command: server.command,
    env: [...server.env],
    name: server.name,
    type: "stdio",
  };
}

function v1Environment(environment: AcpSessionEnvironment): Record<string, unknown> {
  return {
    ...(environment.metadata ? { _meta: { ...environment.metadata } } : {}),
    ...(environment.additionalDirectories.length > 0
      ? { additionalDirectories: [...environment.additionalDirectories] }
      : {}),
    cwd: environment.cwd,
    mcpServers: environment.mcpServers.map(serializeMcpServerV1),
  };
}

function v2Environment(environment: AcpSessionEnvironment): Record<string, unknown> {
  return {
    ...(environment.metadata ? { _meta: { ...environment.metadata } } : {}),
    ...(environment.additionalDirectories.length > 0
      ? { additionalDirectories: [...environment.additionalDirectories] }
      : {}),
    cwd: environment.cwd,
    mcpServers: environment.mcpServers.map(serializeMcpServerV2),
  };
}

function encodeBlock(block: AcpPromptBlock): Record<string, unknown> {
  return block.type === "text"
    ? { text: block.text, type: "text" }
    : { data: block.data, mimeType: block.mimeType, type: "image" };
}

function sessionIdFromResponse(response: unknown): string {
  const record = objectOrEmpty(response);
  return typeof record.sessionId === "string" ? record.sessionId : "";
}

function v1Snapshot(response: unknown): AcpSessionSnapshot {
  const record = objectOrEmpty(response);
  const legacy = legacyModelState.safeParse(record.models);
  const modesRecord = isRecord(record.modes) ? record.modes : undefined;
  const availableModes =
    modesRecord && Array.isArray(modesRecord.availableModes)
      ? modesRecord.availableModes.flatMap((entry) =>
          isRecord(entry) && typeof entry.id === "string" && typeof entry.name === "string"
            ? [{ id: entry.id, name: entry.name }]
            : [],
        )
      : undefined;
  return {
    ...(legacy.success ? { legacyModels: legacy.data } : {}),
    configOptions: sessionOptions(Array.isArray(record.configOptions) ? record.configOptions : []),
    metadata: objectOrEmpty(record._meta),
    ...(modesRecord && typeof modesRecord.currentModeId === "string" && availableModes
      ? {
          modes: {
            availableModes,
            currentModeId: modesRecord.currentModeId,
          },
        }
      : {}),
    sessionId: sessionIdFromResponse(record),
  };
}

function v2Snapshot(sessionId: string, response: unknown): AcpSessionSnapshot {
  const record = objectOrEmpty(response);
  return {
    configOptions: sessionOptions(Array.isArray(record.configOptions) ? record.configOptions : []),
    metadata: objectOrEmpty(record._meta),
    sessionId,
  };
}

export function sessionOptions(options: readonly unknown[]): readonly AcpSessionConfigOption[] {
  return options.flatMap((rawOption): AcpSessionConfigOption[] => {
    const parsed = SessionConfigOptionSchema.safeParse(rawOption);
    if (!parsed.success) return [];
    const option = parsed.data;
    const id = option.configId ?? option.id;
    if (!id) return [];
    if (option.type === "boolean") {
      return [
        {
          ...(option.category ? { category: option.category } : {}),
          currentValue: option.currentValue,
          id,
          name: option.name,
          type: "boolean",
        },
      ];
    }
    if (option.type !== "select") return [];
    const entries = (option.options ?? []).flatMap((entry) => {
      if (isRecord(entry) && Array.isArray(entry.options)) {
        return entry.options.flatMap((nested) => {
          const nestedResult = SessionConfigSelectEntrySchema.safeParse(nested);
          return nestedResult.success ? [nestedResult.data] : [];
        });
      }
      const entryResult = SessionConfigSelectEntrySchema.safeParse(entry);
      return entryResult.success ? [entryResult.data] : [];
    });
    return [
      {
        ...(option.category ? { category: option.category } : {}),
        currentValue: option.currentValue,
        id,
        name: option.name,
        options: entries.map((entry) => ({
          ...(entry.description ? { description: entry.description } : {}),
          label: entry.name,
          value: entry.value,
        })),
        type: "select",
      },
    ];
  });
}

function parsePermissionOptions(rawOptions: unknown): AcpPermissionRequest["options"] {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions.flatMap((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.optionId !== "string" ||
      typeof entry.kind !== "string" ||
      typeof entry.name !== "string"
    ) {
      return [];
    }
    return [
      {
        ...(typeof entry.description === "string" ? { description: entry.description } : {}),
        id: entry.optionId,
        kind: entry.kind,
        label: entry.name,
      },
    ];
  });
}

function parsePermissionRequest(record: Readonly<Record<string, unknown>>): AcpPermissionRequest {
  const options = parsePermissionOptions(record.options);
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
  if ("toolCall" in record && isRecord(record.toolCall)) {
    return {
      options,
      ...(sessionId ? { sessionId } : {}),
      toolCall: parseAcpToolCall(record.toolCall) ?? { id: "unknown-tool-call" },
    };
  }
  const subject = record.subject;
  const title = typeof record.title === "string" ? record.title : "Allow this action?";
  const call: AcpToolCall =
    isRecord(subject) && subject.type === "tool_call" && isRecord(subject.toolCall)
      ? (parseAcpToolCall(subject.toolCall) ?? { id: "unknown-tool-call" })
      : commandPermissionToolCall(subject, title);
  return {
    options,
    ...(sessionId ? { sessionId } : {}),
    toolCall: call,
  };
}

function commandPermissionToolCall(subject: unknown, title: string): AcpToolCall {
  if (!isRecord(subject) || subject.type !== "command" || typeof subject.command !== "string") {
    return { id: "permission", title };
  }
  return {
    id: typeof subject.toolCallId === "string" ? subject.toolCallId : `command:${subject.command}`,
    kind: "execute",
    name: subject.command,
    title,
  };
}

function parseElicitationRequest(record: Readonly<Record<string, unknown>>): AcpElicitationRequest {
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
  const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
  const meta = isRecord(record._meta) ? record._meta : undefined;
  const mode =
    typeof record.mode === "string"
      ? record.mode
      : record.requestedSchema !== undefined
        ? "form"
        : typeof record.url === "string"
          ? "url"
          : "form";
  const message = typeof record.message === "string" ? record.message : "";
  return {
    message,
    ...(meta ? { meta } : {}),
    mode,
    ...(mode === "url" && typeof record.url === "string" ? { url: record.url } : {}),
    ...(mode === "form" ? { requestedSchema: record.requestedSchema } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
  };
}

function sanitizeElicitationResponse(
  response: AcpElicitationResponse,
):
  | { readonly action: "accept"; readonly content: Record<string, AcpElicitationContentValue> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" } {
  if (response.action !== "accept") return { action: response.action };
  const content = Object.fromEntries(
    Object.entries(response.content).filter(
      (entry): entry is [string, AcpElicitationContentValue] => isElicitationValue(entry[1]),
    ),
  );
  return { action: "accept", content };
}

function toJsonRpcErrorObject(error: unknown): {
  readonly code: number;
  readonly data?: unknown;
  readonly message: string;
} {
  if (isRecord(error) && typeof error.code === "number" && Number.isInteger(error.code)) {
    return {
      code: error.code,
      ...(error.data !== undefined ? { data: error.data } : {}),
      message: typeof error.message === "string" ? error.message : "ACP request failed",
    };
  }
  if (error instanceof OpensteerError) {
    const code =
      error.code === "not_found"
        ? -32002
        : error.code === "bad_request"
          ? -32602
          : error.code === "forbidden"
            ? -32600
            : -32603;
    return { code, message: error.message };
  }
  return {
    code: -32603,
    message: error instanceof Error ? error.message : String(error),
  };
}

function errorSummary(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function objectOrEmpty(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

function isElicitationValue(value: unknown): value is string | number | boolean | string[] {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
  );
}

/**
 * Sniffs actual image format from file magic bytes (PNG, JPEG, WebP, GIF, BMP)
 * so mislabeled MIME types never cause upstream `INVALID_ARGUMENT` errors.
 */
export function sniffImageMimeType(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  return undefined;
}

export function acpReadTextFileHandler(
  roots: readonly string[],
  options?: { readonly cwd?: string; readonly maxBytes?: number },
) {
  const maxBytes = options?.maxBytes ?? defaultMaxReadTextFileBytes;
  return async (filePath: string, line?: number | null, limit?: number | null): Promise<string> => {
    const baseCwd = options?.cwd ?? roots[0];
    if (!isAbsolute(filePath) && !baseCwd) {
      throw new OpensteerError({
        code: "bad_request",
        message: "ACP file reads require an absolute path",
      });
    }
    const candidate = isAbsolute(filePath) ? filePath : resolve(baseCwd!, filePath);
    let resolved: string;
    try {
      resolved = await realpath(candidate);
    } catch (error) {
      const code = nodeErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new RequestError(-32002, `Resource not found: ${filePath}`);
      }
      throw error;
    }
    const allowed = await Promise.all(roots.map((root) => realpath(root).catch(() => root)));
    if (!allowed.some((root) => contained(root, resolved))) {
      throw new OpensteerError({
        code: "forbidden",
        message: "ACP file read is outside the session roots",
      });
    }

    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(resolved, "r");
    } catch (error) {
      const code = nodeErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new RequestError(-32002, `Resource not found: ${filePath}`);
      }
      throw error;
    }

    let bytes: Buffer;
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new OpensteerError({
          code: "bad_request",
          message: "ACP file read target must be a regular file",
        });
      }
      if (info.size > maxBytes) {
        throw new OpensteerError({
          code: "bad_request",
          message: `ACP file read exceeds the ${Math.round(maxBytes / (1_024 * 1_024))} MiB size limit`,
        });
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkSize = Math.min(65_536, maxBytes + 1);
      while (total <= maxBytes) {
        const buf = Buffer.allocUnsafe(Math.min(chunkSize, maxBytes + 1 - total));
        const { bytesRead } = await handle.read(buf, 0, buf.length, total);
        if (bytesRead === 0) break;
        chunks.push(buf.subarray(0, bytesRead));
        total += bytesRead;
      }
      if (total > maxBytes) {
        throw new OpensteerError({
          code: "bad_request",
          message: `ACP file read exceeds the ${Math.round(maxBytes / (1_024 * 1_024))} MiB size limit`,
        });
      }
      bytes = Buffer.concat(chunks, total);
    } finally {
      await handle.close();
    }

    if (bytes.includes(0)) {
      throw new OpensteerError({
        code: "bad_request",
        message: "ACP cannot read binary files as text",
      });
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new OpensteerError({
        code: "bad_request",
        message: "ACP cannot read binary files as text",
      });
    }
    if (line === null || line === undefined) return text;
    const start = Math.max(0, line - 1);
    return text
      .split(/(?<=\n)/u)
      .slice(start, limit === null || limit === undefined ? undefined : start + Math.max(0, limit))
      .join("");
  };
}

function contained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
