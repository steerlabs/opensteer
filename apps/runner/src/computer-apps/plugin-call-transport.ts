import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  LocalToolFilesSchema,
  localToolFilesKey,
  localToolTimeoutKey,
} from "@opensteer/integration-core/local-mcp";
import {
  LocalToolCallFilesSchema,
  PluginToolRefusalSchema,
  computerUseOutOfTimeSentence,
  localToolDeadlineKey,
} from "@opensteer/protocol";
import { z } from "zod";
import type { PluginFileFolders, RunFiles } from "../attachments/run-files.js";
import { ComputerAppError } from "./provider.js";

type JsonObject = Readonly<Record<string, z.infer<ReturnType<typeof z.json>>>>;
type RequestId = string | number;

const idSchema = z.union([z.string(), z.number()]);
const JsonObjectSchema = z.record(z.string(), z.json());
const ToolCallSchema = z.object({
  id: idSchema,
  params: z
    .object({
      _meta: JsonObjectSchema.optional(),
      arguments: JsonObjectSchema.optional(),
      name: z.string(),
    })
    .catchall(z.json()),
});
/** A call as the plugin gets it. */
interface ToolCall {
  readonly id: RequestId;
  readonly params: JsonObject;
}
const CancelledSchema = z.object({
  method: z.literal("notifications/cancelled"),
  params: z.object({ requestId: idSchema }),
});
const AnsweredSchema = z.object({ result: z.object({ structuredContent: z.json() }) });
/** What a plugin's `tools/list` says of the tools that move files. */
const ListedSchema = z.object({
  result: z.object({
    tools: z.array(
      z.object({
        _meta: z
          .object({ [localToolFilesKey]: LocalToolFilesSchema.optional().catch(undefined) })
          .optional(),
        name: z.string(),
      }),
    ),
  }),
});

/** What `content` says of a result whose value is in `structuredContent`. */
const resultText = "The result is in structuredContent.";

/** What a session that moves no files is built on. */
export interface PluginCallFiles {
  readonly files: RunFiles | undefined;
  readonly folders: PluginFileFolders;
}

/**
 * Any local plugin's session, whatever serves it, with what a call's `_meta` asks of this computer
 * done here: the time the Host gives a call becomes a deadline on this computer's clock, and files
 * go to or come from the plugin as paths it can use. The plugin sees the deadline, and that a call
 * only reads, and none of the
 * rest. Every other message passes as it is.
 */
export class PluginCallTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #inner: Transport & { readonly stderrTail?: string };
  readonly #files: PluginCallFiles;
  readonly #closed = new AbortController();
  /** Calls whose files are still on their way to the plugin, which has not heard of them. */
  readonly #staging = new Map<RequestId, AbortController>();
  /** Calls the plugin has whose answer this end still works on. */
  readonly #answers = new Map<RequestId, PromiseWithResolvers<JsonObject>>();
  readonly #moving = new Set<Promise<void>>();
  /** The tools that move files, as the plugin listed them. */
  readonly #fileTools = new Set<string>();

  constructor(inner: Transport & { readonly stderrTail?: string }, files: PluginCallFiles) {
    this.#inner = inner;
    this.#files = files;
    inner.onmessage = (message) => this.#receive(message);
    inner.onerror = (error) => this.onerror?.(error);
    inner.onclose = () => {
      for (const answer of this.#answers.values())
        answer.reject(new Error("The plugin closed its session."));
      this.onclose?.();
    };
  }

  get stderrTail(): string {
    return this.#inner.stderrTail ?? "";
  }

  start(): Promise<void> {
    return this.#inner.start();
  }

  /** Confirmed as the plugin's own session is, once no file of it is left behind. */
  async close(): Promise<void> {
    this.#closed.abort();
    try {
      await this.#inner.close();
    } finally {
      await Promise.allSettled(this.#moving);
    }
  }

  async send(input: JSONRPCMessage): Promise<void> {
    if (!("method" in input)) return await this.#inner.send(input);
    const cancelled = CancelledSchema.safeParse(input);
    if (cancelled.success) {
      const staging = this.#staging.get(cancelled.data.params.requestId);
      if (staging) staging.abort();
      else await this.#inner.send(input);
      return;
    }
    if (input.method !== "tools/call") return await this.#inner.send(input);
    // Sent on only as this end read it: one it cannot read may still carry what is this end's.
    const call = ToolCallSchema.safeParse(input);
    if (!call.success) {
      const id = idSchema.safeParse((input as { readonly id?: unknown }).id);
      if (id.success)
        this.#answer({
          jsonrpc: "2.0",
          id: id.data,
          error: { code: -32_602, message: "The parameters are not valid." },
        });
      return;
    }
    const { _meta: meta = {}, arguments: args = {}, ...params } = call.data.params;
    const { [localToolTimeoutKey]: timeout, [localToolFilesKey]: files, ...rest } = meta;
    const deadline = typeof timeout === "number" ? Date.now() + timeout : undefined;
    const own = {
      ...rest,
      ...(deadline === undefined ? {} : { [localToolDeadlineKey]: deadline }),
    };
    const message: ToolCall = {
      id: call.data.id,
      params: {
        ...params,
        arguments: args,
        ...(Object.keys(own).length > 0 ? { _meta: own } : {}),
      },
    };
    if (files === undefined) {
      // Which files a tool is given is settled here alone: it opens whatever path it is told.
      const none = args.files === undefined || (Array.isArray(args.files) && !args.files.length);
      if (!none && this.#fileTools.has(call.data.params.name)) {
        const refusal = { code: "invalid-arguments", message: "Send files from a running task." };
        return this.#answer(toolReply(message.id, { error: refusal }, refusal.message));
      }
      return await this.#inner.send(asMessage(message));
    }
    const moving = this.#move(message, args, files, deadline).finally(() =>
      this.#moving.delete(moving),
    );
    this.#moving.add(moving);
  }

  #receive(message: JSONRPCMessage): void {
    for (const tool of ListedSchema.safeParse(message).data?.result.tools ?? [])
      if (tool._meta?.[localToolFilesKey]) this.#fileTools.add(tool.name);
    const answer = "id" in message && this.#answers.get(message.id as RequestId);
    if (answer && !("method" in message)) answer.resolve(message as unknown as JsonObject);
    else this.onmessage?.(message);
  }

  #answer(message: JsonObject): void {
    this.onmessage?.(message as unknown as JSONRPCMessage);
  }

  /** One call that moves files, answered here once they have moved. */
  async #move(
    { id, params }: ToolCall,
    given: JsonObject,
    asked: JsonObject[string],
    deadline: number | undefined,
  ): Promise<void> {
    const stop = new AbortController();
    const late = new AbortController();
    const timer =
      deadline === undefined
        ? undefined
        : setTimeout(() => late.abort(), Math.max(0, deadline - Date.now()));
    let refused: JsonObject | undefined;
    this.#staging.set(id, stop);
    try {
      const parsed = LocalToolCallFilesSchema.safeParse(asked);
      if (!parsed.success)
        throw new ComputerAppError("invalid-arguments", "The files of this call are not valid.");
      const { files: runFiles, folders } = this.#files;
      if (!runFiles) throw new ComputerAppError("unsupported", "Files cannot be moved here.");
      const { move, ...files } = parsed.data;
      const value = await runFiles.callPlugin(
        { arguments: given, files },
        move,
        folders,
        AbortSignal.any([stop.signal, late.signal, this.#closed.signal]),
        async (args, signal) => {
          signal.throwIfAborted();
          // From here a cancellation is the plugin's to answer.
          this.#staging.delete(id);
          const answer = Promise.withResolvers<JsonObject>();
          this.#answers.set(id, answer);
          await this.#inner.send(asMessage({ id, params: { ...params, arguments: { ...args } } }));
          const reply = await answer.promise;
          const answered = AnsweredSchema.safeParse(reply);
          if (!answered.success || refuses(reply)) {
            refused = reply;
            throw new ComputerAppError("failed", "The tool refused the call.");
          }
          return answered.data.result.structuredContent;
        },
      );
      this.#answer(toolReply(id, value));
    } catch (error) {
      if (refused) return this.#answer(refused);
      const refusal = stop.signal.aborted
        ? { code: "failed", message: "The call was stopped before anything was changed." }
        : late.signal.aborted && this.#staging.has(id)
          ? { code: "failed", message: computerUseOutOfTimeSentence }
          : error instanceof ComputerAppError
            ? { code: error.code, message: error.message }
            : { code: "failed", message: "The request could not be completed." };
      this.#answer(toolReply(id, { error: refusal }, refusal.message));
    } finally {
      clearTimeout(timer);
      this.#staging.delete(id);
      this.#answers.delete(id);
    }
  }
}

function asMessage(call: ToolCall): JSONRPCMessage {
  return { jsonrpc: "2.0", id: call.id, method: "tools/call", params: call.params };
}

function refuses(reply: JsonObject): boolean {
  return (
    z.object({ result: z.object({ isError: z.literal(true) }) }).safeParse(reply).success ||
    z.object({ result: PluginToolRefusalSchema }).safeParse(reply).success
  );
}

function toolReply(
  id: RequestId,
  structuredContent: JsonObject[string],
  refusal?: string,
): JsonObject {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      ...(refusal === undefined ? {} : { isError: true }),
      content: [{ type: "text", text: refusal ?? resultText }],
      structuredContent,
    },
  };
}
