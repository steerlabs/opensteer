import * as acpV1 from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { OpensteerError } from "@opensteer/core";
import { Deferred } from "@opensteer/harness";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { SupervisedProcess } from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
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

export interface AcpProtocolHandlers {
  readonly elicitation: (
    request: AcpElicitationRequest,
    signal: AbortSignal,
  ) => Promise<AcpElicitationResponse>;
  readonly permission: (
    request: AcpPermissionRequest,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly readTextFile: (
    path: string,
    line?: number | null,
    limit?: number | null,
  ) => Promise<string>;
  readonly update: (sessionId: string, update: unknown) => void;
}

export interface AcpMcpServer {
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly name: string;
  readonly type: "http";
  readonly url: string;
}

export interface AcpSessionEnvironment {
  readonly additionalDirectories: readonly string[];
  readonly cwd: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly mcpServers: readonly AcpMcpServer[];
}

export interface AcpPromptResult {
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
  authenticate(methodId: string, signal: AbortSignal): Promise<void>;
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

const SetModelResponseSchema = z.looseObject({});
const ExtensionSessionUpdateSchema = z.looseObject({
  sessionId: z.string(),
  update: z.unknown(),
});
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

export function createAcpProtocolClient(options: {
  readonly handlers: AcpProtocolHandlers;
  readonly process: SupervisedProcess;
  readonly stdout?: AsyncIterable<Buffer>;
  readonly version: AcpProtocolVersion;
}): AcpProtocolClient {
  return options.version === 1
    ? createV1Client(options.process, options.handlers, options.stdout)
    : createV2Client(options.process, options.handlers, options.stdout);
}

// Both SDKs discard unknown notifications. Copilot sends the parent of a
// text delta in the extension notification immediately before the ACP chunk.
function dispatchCopilotEvent(message: unknown, handlers: AcpProtocolHandlers): boolean {
  if (
    !isRecord(message) ||
    "id" in message ||
    (message.method !== "github.com/copilot/sessionEvent" &&
      message.method !== "_github.com/copilot/sessionEvent") ||
    !isRecord(message.params) ||
    typeof message.params.sessionId !== "string"
  )
    return false;
  handlers.update(message.params.sessionId, {
    sessionUpdate: "github.com/copilot/sessionEvent",
    event: message.params,
  });
  return true;
}

function authMethod(
  id: string,
  method: { readonly name: string; readonly _meta?: unknown },
  type: unknown,
) {
  // Some agents (including codex-acp) advertise API keys as an ordinary
  // agent method, with the actual input contract in extension metadata.
  const environment = type === "env_var" || isRecord(objectOrEmpty(method._meta)["api-key"]);
  return {
    id,
    name: method.name,
    ...(type === "terminal" ? { terminal: true as const } : {}),
    ...(environment ? { environment: true as const } : {}),
  };
}

function createV1Client(
  process: SupervisedProcess,
  handlers: AcpProtocolHandlers,
  stdout: AsyncIterable<Buffer> = process.stdout,
): AcpProtocolClient {
  const app = acpV1
    .client({ name: "Opensteer" })
    .onRequest(acpV1.methods.client.session.requestPermission, async ({ params, signal }) => {
      const optionId = await handlers.permission(permissionRequestV1(params), signal);
      return {
        outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
      };
    })
    .onRequest(acpV1.methods.client.fs.readTextFile, async ({ params }) => ({
      content: await handlers.readTextFile(params.path, params.line, params.limit),
    }))
    .onRequest(acpV1.methods.client.fs.writeTextFile, () => {
      throw new OpensteerError({ code: "forbidden", message: "ACP file writes are disabled" });
    })
    .onRequest(acpV1.methods.client.elicitation.create, async ({ params, signal }) =>
      sanitizeElicitationResponse(await handlers.elicitation(elicitationRequest(params), signal)),
    );
  const pendingPromptWrites: (() => void)[] = [];
  const stdinSink = createStdinSink(process.child.stdin);
  const stream = acpV1.ndJsonStream(
    stdinSink.stream,
    Readable.toWeb(Readable.from(stdout)) as ReadableStream<Uint8Array>,
  );
  const writable = observePromptWrites(
    stream.writable,
    acpV1.methods.agent.session.prompt,
    pendingPromptWrites,
    stdinSink.setNextWriteHook,
  );
  // ACP v1's SDK decodes unknown auth variants as legacy login methods.
  // Preserve the discriminator before decoding so an API key or shell flow
  // can never be offered as a browser challenge.
  const authTypes = new Map<string, string>();
  // SDK dispatch walks async handlers; project updates before a following RPC response can settle.
  const readable = stream.readable.pipeThrough(
    new TransformStream({
      transform(message, controller) {
        if (
          isRecord(message) &&
          "result" in message &&
          isRecord(message.result) &&
          Array.isArray(message.result.authMethods)
        ) {
          for (const item of message.result.authMethods)
            if (isRecord(item) && typeof item.id === "string" && typeof item.type === "string")
              authTypes.set(item.id, item.type);
        }
        if (dispatchCopilotEvent(message, handlers)) return;
        if (
          isRecord(message) &&
          !("id" in message) &&
          [
            "session/update",
            "x.ai/session/update",
            "_x.ai/session/update",
            "x.ai/session_notification",
            "_x.ai/session_notification",
          ].includes(String(message.method))
        ) {
          const parsed = ExtensionSessionUpdateSchema.safeParse(message.params);
          if (parsed.success) handlers.update(parsed.data.sessionId, parsed.data.update);
          return;
        }
        controller.enqueue(message);
      },
    }),
  );
  const connection = app.connect({ ...stream, readable, writable });
  const agent = connection.agent;
  return {
    version: 1,
    requestExtension: (method, params, signal) =>
      agent.request<unknown, unknown>(method, params, { cancellationSignal: signal }),
    close: (error) => connection.close(error),
    initialize: async (options) => {
      const response = (await withTimeout(
        agent.request(
          acpV1.methods.agent.initialize,
          {
            protocolVersion: 1,
            clientCapabilities: v1Capabilities(options.capabilities),
            clientInfo: options.info,
            ...(options.metadata ? { _meta: { ...options.metadata } } : {}),
          },
          { cancellationSignal: options.signal },
        ),
        options.deadlineMs,
        {
          signal: options.signal,
          timeoutError: () =>
            new OpensteerError({ code: "timeout", message: "ACP initialize timed out" }),
        },
      )) as acpV1.InitializeResponse;
      return {
        agentCapabilities: objectOrEmpty(response.agentCapabilities),
        ...(response.agentInfo ? { agentInfo: response.agentInfo } : {}),
        authMethods: (response.authMethods ?? []).map((method) =>
          authMethod(method.id, method, authTypes.get(method.id)),
        ),
        metadata: objectOrEmpty(response._meta),
        protocolVersion: response.protocolVersion,
      };
    },
    authenticate: async (methodId, signal) => {
      await agent.request(
        acpV1.methods.agent.authenticate,
        { methodId },
        { cancellationSignal: signal },
      );
    },
    logout: async (signal) => {
      await agent.request<unknown, unknown>("logout", {}, { cancellationSignal: signal });
    },
    newSession: async (environment, signal) =>
      v1Snapshot(
        await agent.request(acpV1.methods.agent.session.new, v1Environment(environment), {
          cancellationSignal: signal,
        }),
      ),
    resumeSession: async (reference, environment, policy, signal) => {
      if (policy.method === "load") {
        const response = await agent.request(
          acpV1.methods.agent.session.load,
          { ...v1Environment(environment), sessionId: reference },
          { cancellationSignal: signal },
        );
        return v1Snapshot({ sessionId: reference, ...response });
      }
      const response = await agent.request(
        acpV1.methods.agent.session.resume,
        { ...v1Environment(environment), sessionId: reference },
        { cancellationSignal: signal },
      );
      return v1Snapshot({ sessionId: reference, ...response });
    },
    setMode: async (sessionId, modeId, signal) => {
      await agent.request(
        acpV1.methods.agent.session.setMode,
        { sessionId, modeId },
        { cancellationSignal: signal },
      );
    },
    setModel: async (sessionId, modelId, metadata, signal) => {
      const response = await agent.request<unknown, unknown>(
        "session/set_model",
        { sessionId, modelId, ...(metadata ? { _meta: { ...metadata } } : {}) },
        { cancellationSignal: signal },
      );
      SetModelResponseSchema.parse(response);
    },
    setConfigOption: async (sessionId, option, signal) => {
      const response = await agent.request(
        acpV1.methods.agent.session.setConfigOption,
        option.type === "boolean"
          ? { configId: option.id, sessionId, type: "boolean", value: Boolean(option.value) }
          : { configId: option.id, sessionId, value: String(option.value) },
        { cancellationSignal: signal },
      );
      return sessionOptions(response.configOptions);
    },
    prompt: async (sessionId, blocks, signal, options) => {
      const onWritten = () => {
        options?.onWritten?.();
      };
      pendingPromptWrites.push(onWritten);
      try {
        const response = await agent.request(
          acpV1.methods.agent.session.prompt,
          {
            sessionId,
            prompt: blocks.map(v1Block),
            ...(options?.metadata ? { _meta: { ...options.metadata } } : {}),
          },
          { cancellationSignal: signal },
        );
        return {
          stopReason: response.stopReason,
          ...(response.usage ? { usage: promptUsage(response.usage) } : {}),
        };
      } finally {
        const index = pendingPromptWrites.indexOf(onWritten);
        if (index >= 0) pendingPromptWrites.splice(index, 1);
      }
    },
    cancel: (sessionId, metadata) =>
      agent.notify(acpV1.methods.agent.session.cancel, {
        sessionId,
        ...(metadata ? { _meta: { ...metadata } } : {}),
      }),
    closeSession: async (sessionId) => {
      await agent.request(acpV1.methods.agent.session.close, { sessionId });
    },
  };
}

function createV2Client(
  process: SupervisedProcess,
  handlers: AcpProtocolHandlers,
  stdout: AsyncIterable<Buffer> = process.stdout,
): AcpProtocolClient {
  const idle = new Map<string, { readonly done: Deferred<string>; running: boolean }>();
  const app = acpV2
    .client({ name: "Opensteer" })
    .onNotification(acpV2.methods.client.session.update, ({ params }) => {
      handlers.update(params.sessionId, params.update);
      const state = v2State(params.update);
      const turn = idle.get(params.sessionId);
      if (!turn || !state) return;
      if (state.state === "running" || state.state === "requires_action") turn.running = true;
      if (state.state === "idle" && turn.running) turn.done.resolve(state.stopReason ?? "end_turn");
    })
    .onRequest(acpV2.methods.client.session.requestPermission, async ({ params, signal }) => {
      const optionId = await handlers.permission(permissionRequestV2(params), signal);
      return {
        outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
      };
    })
    .onRequest(acpV2.methods.client.elicitation.create, async ({ params, signal }) =>
      sanitizeElicitationResponse(await handlers.elicitation(elicitationRequest(params), signal)),
    );
  const pendingPromptWrites: (() => void)[] = [];
  const stdinSink = createStdinSink(process.child.stdin);
  const rawStream = acpV2.ndJsonStream(
    stdinSink.stream,
    Readable.toWeb(Readable.from(stdout)) as ReadableStream<Uint8Array>,
  );
  const connection = app.connect({
    ...rawStream,
    readable: rawStream.readable.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          if (!dispatchCopilotEvent(message, handlers)) controller.enqueue(message);
        },
      }),
    ),
    writable: observePromptWrites(
      rawStream.writable,
      acpV2.methods.agent.session.prompt,
      pendingPromptWrites,
      stdinSink.setNextWriteHook,
    ),
  });
  const agent = connection.agent;
  return {
    version: 2,
    close: (error) => connection.close(error),
    initialize: async (options) => {
      const response = (await withTimeout(
        agent.request(
          acpV2.methods.agent.initialize,
          {
            protocolVersion: 2,
            info: options.info,
            capabilities: sharedCapabilities(options.capabilities),
            ...(options.metadata ? { _meta: { ...options.metadata } } : {}),
          },
          { cancellationSignal: options.signal },
        ),
        options.deadlineMs,
        {
          signal: options.signal,
          timeoutError: () =>
            new OpensteerError({ code: "timeout", message: "ACP initialize timed out" }),
        },
      )) as acpV2.InitializeResponse;
      return {
        agentCapabilities: objectOrEmpty(response.capabilities),
        agentInfo: response.info,
        authMethods: (response.authMethods ?? []).map((method) =>
          authMethod(method.methodId, method, method.type),
        ),
        metadata: objectOrEmpty(response._meta),
        protocolVersion: response.protocolVersion,
      };
    },
    authenticate: async (methodId, signal) => {
      await agent.request(
        acpV2.methods.agent.auth.login,
        { methodId },
        { cancellationSignal: signal },
      );
    },
    logout: async (signal) => {
      await agent.request(acpV2.methods.agent.auth.logout, {}, { cancellationSignal: signal });
    },
    newSession: async (environment, signal) => {
      const response = await agent.request(
        acpV2.methods.agent.session.new,
        v2Environment(environment),
        { cancellationSignal: signal },
      );
      return v2Snapshot(response.sessionId, response);
    },
    resumeSession: async (reference, environment, policy, signal) => {
      const response = await agent.request(
        acpV2.methods.agent.session.resume,
        {
          ...v2Environment(environment),
          sessionId: reference,
          ...(policy.method === "load" ? { replayFrom: { type: "start" as const } } : {}),
        },
        { cancellationSignal: signal },
      );
      return v2Snapshot(reference, response);
    },
    setMode: async (sessionId, modeId, signal) => {
      await agent.request(
        acpV2.methods.agent.session.setConfigOption,
        { configId: "mode", sessionId, type: "id", value: modeId },
        { cancellationSignal: signal },
      );
    },
    setModel: async (sessionId, modelId, _metadata, signal) => {
      await agent.request(
        acpV2.methods.agent.session.setConfigOption,
        { configId: "model", sessionId, type: "id", value: modelId },
        { cancellationSignal: signal },
      );
    },
    setConfigOption: async (sessionId, option, signal) => {
      const response = await agent.request(
        acpV2.methods.agent.session.setConfigOption,
        option.type === "boolean"
          ? { configId: option.id, sessionId, type: "boolean", value: Boolean(option.value) }
          : { configId: option.id, sessionId, type: "id", value: String(option.value) },
        { cancellationSignal: signal },
      );
      return sessionOptions(response.configOptions);
    },
    prompt: async (sessionId, blocks, signal, options) => {
      if (idle.has(sessionId))
        throw new OpensteerError({
          code: "conflict",
          message: "ACP session already has an active prompt",
        });
      const turn = { done: new Deferred<string>(), running: false };
      idle.set(sessionId, turn);
      const onWritten = () => {
        options?.onWritten?.();
      };
      pendingPromptWrites.push(onWritten);
      try {
        const request = agent.request(
          acpV2.methods.agent.session.prompt,
          { sessionId, prompt: blocks.map(v2Block) },
          { cancellationSignal: signal },
        );
        const [, stopReason] = await Promise.all([request, turn.done.promise]);
        return { stopReason };
      } finally {
        const index = pendingPromptWrites.indexOf(onWritten);
        if (index >= 0) pendingPromptWrites.splice(index, 1);
        idle.delete(sessionId);
      }
    },
    cancel: (sessionId, metadata) =>
      agent.notify(acpV2.methods.agent.session.cancel, {
        sessionId,
        ...(metadata ? { _meta: { ...metadata } } : {}),
      }),
    closeSession: async (sessionId) => {
      await agent.request(acpV2.methods.agent.session.close, { sessionId });
    },
  };
}

/**
 * Wraps a Node `Writable` child stdin stream so each web `writer.write(chunk)`
 * settles only when `stdin.write(chunk, callback)` invokes its callback (or
 * the stream errors/closes). Unlike `Writable.toWeb`, this does not resolve
 * early while buffered below `highWaterMark`, so an immediate or async EPIPE
 * rejects the write before `observePromptWrites` reports the prompt written.
 * When `nextWriteHook` is armed for a `session/prompt` frame, it fires
 * synchronously inside the successful `stdin.write` callback so an immediate
 * response on `stdout` cannot race ahead of the prompt-written fence.
 */
function createStdinSink(stdin: Writable): {
  readonly stream: WritableStream<Uint8Array>;
  readonly setNextWriteHook: (hook: (() => void) | undefined) => void;
} {
  let streamError: unknown;
  let hasStreamError = false;
  let nextWriteHook: (() => void) | undefined;
  const onError = (error: unknown) => {
    if (!hasStreamError) {
      hasStreamError = true;
      streamError = error;
    }
  };
  stdin.on("error", onError);
  const stream = new WritableStream<Uint8Array>({
    write(chunk) {
      const onSuccess = nextWriteHook;
      nextWriteHook = undefined;
      if (hasStreamError) return Promise.reject(streamError);
      if (stdin.destroyed || stdin.writableEnded) {
        return Promise.reject(stdin.errored ?? new Error("ACP stdin is closed"));
      }
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error | null) => {
          if (settled) return;
          settled = true;
          stdin.off("error", onWriteError);
          stdin.off("close", onClose);
          if (error) {
            reject(error);
          } else {
            onSuccess?.();
            resolve();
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
    close() {
      nextWriteHook = undefined;
      stdin.off("error", onError);
      if (stdin.destroyed || stdin.writableEnded) return;
      return new Promise<void>((resolve) => {
        stdin.end(() => resolve());
      });
    },
    abort(reason) {
      nextWriteHook = undefined;
      stdin.off("error", onError);
      if (!stdin.destroyed) {
        stdin.destroy(reason instanceof Error ? reason : undefined);
      }
    },
  });
  return {
    stream,
    setNextWriteHook: (hook) => {
      nextWriteHook = hook;
    },
  };
}

function observePromptWrites<Message>(
  streamWritable: WritableStream<Message>,
  promptMethod: string,
  pendingPromptWrites: (() => void)[],
  setNextWriteHook: (hook: (() => void) | undefined) => void,
): WritableStream<Message> {
  return new WritableStream<Message>({
    async write(message) {
      const onWritten =
        isRecord(message) && message.method === promptMethod
          ? pendingPromptWrites.shift()
          : undefined;
      let notified = false;
      const notifyOnce = onWritten
        ? () => {
            if (notified) return;
            notified = true;
            onWritten();
          }
        : undefined;
      setNextWriteHook(notifyOnce);
      const writer = streamWritable.getWriter();
      try {
        await writer.write(message);
      } finally {
        setNextWriteHook(undefined);
        writer.releaseLock();
      }
      notifyOnce?.();
    },
    close() {
      return streamWritable.close();
    },
    abort(reason) {
      return streamWritable.abort(reason);
    },
  });
}

function sharedCapabilities(capabilities: AcpClientCapabilities) {
  const elicitation = {
    ...(capabilities.elicitation ? { form: {} } : {}),
    ...(capabilities.urlElicitation ? { url: {} } : {}),
  };
  return {
    ...(capabilities.metadata ? { _meta: { ...capabilities.metadata } } : {}),
    ...(capabilities.elicitation || capabilities.urlElicitation ? { elicitation } : {}),
  };
}

function v1Capabilities(capabilities: AcpClientCapabilities): acpV1.ClientCapabilities {
  return {
    ...(capabilities.fileSystem === "read-only"
      ? { fs: { readTextFile: true, writeTextFile: false } }
      : {}),
    terminal: false,
    session: { configOptions: { boolean: {} } },
    ...sharedCapabilities(capabilities),
  };
}

function v1Environment(environment: AcpSessionEnvironment): acpV1.NewSessionRequest {
  return {
    ...(environment.metadata ? { _meta: { ...environment.metadata } } : {}),
    cwd: environment.cwd,
    additionalDirectories: [...environment.additionalDirectories],
    mcpServers: environment.mcpServers.map((server) => ({
      ...server,
      headers: [...server.headers],
    })),
  };
}

function v2Environment(environment: AcpSessionEnvironment): acpV2.NewSessionRequest {
  return {
    ...(environment.metadata ? { _meta: { ...environment.metadata } } : {}),
    cwd: environment.cwd,
    additionalDirectories: [...environment.additionalDirectories],
    mcpServers: environment.mcpServers.map((server) => ({
      ...server,
      headers: [...server.headers],
    })),
  };
}

function v1Block(block: AcpPromptBlock): acpV1.ContentBlock {
  return block.type === "text"
    ? { type: "text", text: block.text }
    : { type: "image", data: block.data, mimeType: block.mimeType };
}

function v2Block(block: AcpPromptBlock): acpV2.ContentBlock {
  return block.type === "text"
    ? { type: "text", text: block.text }
    : { type: "image", data: block.data, mimeType: block.mimeType };
}

// ACP moved models into configOptions. Some v1 agents still send the older state.
const legacyModelState = z.object({
  currentModelId: z.string(),
  availableModels: z.array(z.object({ modelId: z.string(), name: z.string() })),
});
function v1Snapshot(response: acpV1.NewSessionResponse): AcpSessionSnapshot {
  const legacy = legacyModelState.safeParse("models" in response ? response.models : undefined);
  return {
    ...(legacy.success ? { legacyModels: legacy.data } : {}),
    configOptions: sessionOptions(response.configOptions ?? []),
    metadata: objectOrEmpty(response._meta),
    ...(response.modes
      ? {
          modes: {
            currentModeId: response.modes.currentModeId,
            availableModes: response.modes.availableModes.map(({ id, name }) => ({ id, name })),
          },
        }
      : {}),
    sessionId: response.sessionId,
  };
}

function v2Snapshot(
  sessionId: string,
  response: acpV2.NewSessionResponse | acpV2.ResumeSessionResponse,
): AcpSessionSnapshot {
  return {
    configOptions: sessionOptions(response.configOptions ?? []),
    metadata: objectOrEmpty(response._meta),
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

function permissionOptions(
  options: readonly (acpV1.PermissionOption | acpV2.PermissionOption)[],
): AcpPermissionRequest["options"] {
  return options.map((option) => ({
    id: option.optionId,
    kind: option.kind,
    label: option.name,
  }));
}

function permissionRequestV1(request: acpV1.RequestPermissionRequest): AcpPermissionRequest {
  return {
    options: permissionOptions(request.options),
    sessionId: request.sessionId,
    toolCall: toolCall(request.toolCall),
  };
}

function permissionRequestV2(request: acpV2.RequestPermissionRequest): AcpPermissionRequest {
  const subject = request.subject;
  const call =
    isRecord(subject) && subject.type === "tool_call" && isRecord(subject.toolCall)
      ? toolCall(subject.toolCall)
      : commandPermissionToolCall(subject, request.title);
  return { options: permissionOptions(request.options), toolCall: call };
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

function toolCall(call: unknown): AcpToolCall {
  return parseAcpToolCall(call) ?? { id: "unknown-tool-call" };
}

function elicitationRequest(
  request: acpV1.CreateElicitationRequest | acpV2.CreateElicitationRequest,
): AcpElicitationRequest {
  const sessionId =
    "sessionId" in request && typeof request.sessionId === "string" ? request.sessionId : undefined;
  const toolCallId =
    "toolCallId" in request && typeof request.toolCallId === "string"
      ? request.toolCallId
      : undefined;
  const meta = "_meta" in request && isRecord(request._meta) ? request._meta : undefined;
  return {
    message: request.message,
    ...(meta ? { meta } : {}),
    mode: request.mode,
    ...(request.mode === "url" && typeof request.url === "string" ? { url: request.url } : {}),
    ...(request.mode === "form" ? { requestedSchema: request.requestedSchema } : {}),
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

function promptUsage(usage: acpV1.Usage): NonNullable<AcpPromptResult["usage"]> {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedReadTokens === null || usage.cachedReadTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedReadTokens }),
    ...(usage.cachedWriteTokens === null || usage.cachedWriteTokens === undefined
      ? {}
      : { cacheWriteTokens: usage.cachedWriteTokens }),
    ...(usage.thoughtTokens === null || usage.thoughtTokens === undefined
      ? {}
      : { reasoningTokens: usage.thoughtTokens }),
  };
}

function v2State(
  update: acpV2.SessionUpdate,
): { readonly state: string; readonly stopReason?: string } | undefined {
  if (update.sessionUpdate !== "state_update" || typeof update.state !== "string") return undefined;
  return {
    state: update.state,
    ...(update.state === "idle" && typeof update.stopReason === "string"
      ? { stopReason: update.stopReason }
      : {}),
  };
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

export function acpReadTextFileHandler(roots: readonly string[]) {
  return async (path: string, line?: number | null, limit?: number | null): Promise<string> => {
    if (!isAbsolute(path))
      throw new OpensteerError({
        code: "bad_request",
        message: "ACP file reads require an absolute path",
      });
    const resolved = await realpath(path);
    const allowed = await Promise.all(roots.map((root) => realpath(root).catch(() => root)));
    if (!allowed.some((root) => contained(root, resolved))) {
      throw new OpensteerError({
        code: "forbidden",
        message: "ACP file read is outside the session roots",
      });
    }
    const bytes = await readFile(resolved);
    if (bytes.includes(0))
      throw new OpensteerError({
        code: "bad_request",
        message: "ACP cannot read binary files as text",
      });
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
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}
