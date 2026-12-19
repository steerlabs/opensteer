import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import { parseComputerAppConfig } from "@opensteer/integration-core/computer-app";
import {
  ComputerAppErrorCodeSchema,
  ComputerAppFilesSchema,
  ComputerUseDataAppIdSchema,
  computerAppFrameFits,
  computerAppMaxTimeoutMs,
  computerUseOutOfTimeSentence,
  type AppleDataPluginsMcpParams,
  type ComputerAppFiles,
} from "@opensteer/protocol";
import { z } from "zod";
import type { RunFiles } from "../attachments/run-files.js";
import { ComputerUseBridgeError, computerUseRunnerGraceMs } from "./computer-use-bridge-client.js";
import type { ComputerUseHandler } from "./computer-use-handler.js";
import { ComputerAppError } from "./provider.js";

type JsonObject = AppleDataPluginsMcpParams["message"];

/** The plugins that come with this computer, as `builtin` MCP sessions reach them. */
export interface BuiltinPlugins {
  has(pluginId: string): boolean;
  /**
   * One JSON-RPC message in, at most one out; null for a notification. Aborting `signal` stops
   * the call where it runs: it then settles at once, `failed` when nothing of it can change
   * anything any more, and `outcome-unknown` (as when its answer is lost) when a change may be
   * under way.
   */
  request(
    params: AppleDataPluginsMcpParams,
    options: { readonly deadline: number; readonly signal: AbortSignal },
  ): Promise<JsonObject | null>;
}

/** A Mac's, which Opensteer Apple Data serves over the desktop's bridge. */
export function macBuiltinPlugins(
  computerUse: Pick<ComputerUseHandler, "pluginsMcp">,
): BuiltinPlugins {
  return {
    has: (pluginId) => ComputerUseDataAppIdSchema.safeParse(pluginId).success,
    request: async (params, options) => await computerUse.pluginsMcp(params, options),
  };
}

export interface BuiltinSessionOptions {
  readonly files: RunFiles | undefined;
  /** A tool was refused for a macOS grant, so the app's readiness is worth reading again. */
  readonly permissionRequired: () => void;
}

const idSchema = z.union([z.string(), z.number()]);
const MessageSchema = z.record(z.string(), z.json());
const CancelledSchema = z.object({
  method: z.literal("notifications/cancelled"),
  params: z.object({ requestId: idSchema }),
});
const ToolCallSchema = z.object({
  id: idSchema,
  params: z
    .object({
      _meta: z.record(z.string(), z.json()).optional(),
      arguments: z.record(z.string(), z.json()).default({}),
      name: z.string(),
    })
    .catchall(z.json()),
});
/** A call as the Mac gets it: its `_meta` is between the Host and this Runner. */
interface ToolCall {
  readonly id: string | number;
  readonly params: { readonly arguments: JsonObject; readonly name: string } & JsonObject;
}
const toolCallMessage = ({ id, params }: ToolCall): JsonObject => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params,
});
const ToolRefusalSchema = z.looseObject({
  result: z.looseObject({
    isError: z.literal(true),
    structuredContent: z.looseObject({ error: z.looseObject({ code: z.string() }) }),
  }),
});
/** Where the Host puts, on a `tools/call`, what an invoke's `files` says. */
const filesKey = "opensteer/files";
/** The Mac's vocabulary is computer use's; the Host reads an app's narrower one. */
const AppErrorCodeSchema = ComputerAppErrorCodeSchema.catch("failed");
const ToolValueSchema = z.object({ result: z.object({ structuredContent: z.json() }) });

/** What `content` says of a result, as the Mac's own does: the Host reads `structuredContent`. */
const resultText = "The result is in structuredContent.";

type Carry = (
  message: JsonObject,
  signal: AbortSignal,
  scratchDirectory?: string,
) => Promise<JsonObject | null>;

/**
 * The MCP session of one built-in plugin: no process, only messages carried to
 * the app that serves it. A message that cannot be carried is answered here,
 * in the words of the tool that was called, so the session goes on.
 *
 * Closing stops every call where it runs and is confirmed only when none of the session's calls
 * can still start a change: a call whose outcome is unknown — its change was under way, or its
 * answer was lost — keeps the close unconfirmed until its deadline, past which the Mac starts no
 * change for it.
 */
export class BuiltinPluginTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #pluginId: string;
  readonly #plugins: BuiltinPlugins;
  readonly #options: BuiltinSessionOptions;
  readonly #inFlight = new Map<string | number, AbortController>();
  readonly #closed = new AbortController();
  /** Every message still being answered, which closing waits for. */
  readonly #running = new Set<Promise<unknown>>();
  /** Until when a call whose outcome is unknown may still change something on the Mac. */
  #unknownUntil = 0;

  constructor(pluginId: string, plugins: BuiltinPlugins, options: BuiltinSessionOptions) {
    this.#pluginId = pluginId;
    this.#plugins = plugins;
    this.#options = options;
  }

  async start(): Promise<void> {}

  /** Rejects when a call of this session may still change something. */
  async close(): Promise<void> {
    this.#closed.abort();
    // Each call settles as soon as the Mac says whether it stopped.
    await Promise.allSettled(this.#running);
    if (Date.now() < this.#unknownUntil)
      throw new Error("A call of this session may still change something on the Mac.");
  }

  /** Settles once the message is answered. */
  async send(input: JSONRPCMessage): Promise<void> {
    if (this.#closed.signal.aborted) return;
    const running = this.#send(input);
    this.#running.add(running);
    try {
      await running;
    } finally {
      this.#running.delete(running);
    }
  }

  async #send(input: JSONRPCMessage): Promise<void> {
    // The Host stops waiting this long after it sends, so staging files and the Mac's own work
    // share it: nothing may begin a write later.
    const deadline = Date.now() + computerAppMaxTimeoutMs;
    const message = MessageSchema.parse(input);
    const cancelled = CancelledSchema.safeParse(message);
    if (cancelled.success) {
      this.#inFlight.get(cancelled.data.params.requestId)?.abort();
      return;
    }
    const id = idSchema.safeParse(message.id);
    const abort = new AbortController();
    if (id.success) this.#inFlight.set(id.data, abort);
    const signal = AbortSignal.any([abort.signal, this.#closed.signal]);
    try {
      const reply = await this.#answer(message, deadline, signal);
      // Nobody reads the answer to a request its caller withdrew.
      if (!reply || signal.aborted) return;
      const refusal = ToolRefusalSchema.safeParse(reply);
      if (refusal.success) {
        const { error } = refusal.data.result.structuredContent;
        error.code = AppErrorCodeSchema.parse(error.code);
        if (error.code === "permission-required") this.#options.permissionRequired();
      }
      this.onmessage?.((refusal.data ?? reply) as JSONRPCMessage);
    } finally {
      if (id.success && this.#inFlight.get(id.data) === abort) this.#inFlight.delete(id.data);
    }
  }

  async #answer(
    message: JsonObject,
    deadline: number,
    signal: AbortSignal,
  ): Promise<JsonObject | null> {
    const carry: Carry = async (message, signal, scratchDirectory) =>
      await this.#plugins
        .request(
          {
            message,
            pluginId: this.#pluginId,
            ...(scratchDirectory === undefined ? {} : { scratchDirectory }),
          },
          { deadline, signal },
        )
        .catch((error: unknown) => {
          // Every hop answers by the deadline and its grace, and the Mac starts no change past
          // the deadline: until then, this call may still be changing something.
          if (error instanceof ComputerUseBridgeError && error.code === "outcome-unknown")
            this.#unknownUntil = Math.max(this.#unknownUntil, deadline + computerUseRunnerGraceMs);
          throw error;
        });
    const { data: id } = idSchema.safeParse(message.id);
    const calls = message.method === "tools/call";
    const call = calls ? ToolCallSchema.safeParse(message) : undefined;
    try {
      // A call is only ever sent on as this Runner read it: one it cannot read may still carry
      // the Host's `_meta`.
      if (call && !call.success)
        return id === undefined ? null : rpcError(id, -32_602, "The parameters are not valid.");
      const reply = call
        ? await this.#call(call.data, deadline, signal, carry)
        : await carry(message, signal);
      if (reply && !computerAppFrameFits({ message: reply, fence: "x".repeat(1_024) }))
        throw new ComputerUseBridgeError("failed", "That answer is too large. Ask for less.");
      return reply;
    } catch (error) {
      if (id === undefined) return null;
      const refusal =
        error instanceof ComputerUseBridgeError || error instanceof ComputerAppError
          ? { code: error.code, message: error.message }
          : { code: "failed", message: "The request could not be completed." };
      return calls
        ? toolReply(id, { error: refusal }, refusal.message, true)
        : rpcError(id, -32_603, refusal.message);
    }
  }

  /** One `tools/call`, with the files its `_meta` names. */
  async #call(
    { id, params: { _meta: meta, ...params } }: z.infer<typeof ToolCallSchema>,
    deadline: number,
    signal: AbortSignal,
    carry: Carry,
  ): Promise<JsonObject | null> {
    const files = ComputerAppFilesSchema.optional().safeParse(meta?.[filesKey]);
    if (!files.success)
      throw new ComputerAppError("invalid-arguments", "The files of this call are not valid.");
    const call: ToolCall = { id, params };
    const moves = this.#moves(call, files.data);
    return moves
      ? await this.#callWithFiles(call, moves, files.data, deadline, signal, carry)
      : await carry(toolCallMessage(call), signal);
  }

  /** Which way this call's files go, or undefined when it moves none. */
  #moves(call: ToolCall, files: ComputerAppFiles | undefined): "export" | "send" | undefined {
    const definition = getDeviceDefinition(this.#pluginId);
    const operation =
      definition &&
      parseComputerAppConfig(definition).operations.find(({ name }) => name === call.params.name);
    if (operation?.files !== "send") return operation?.files;
    const named = call.params.arguments.files;
    return files || (Array.isArray(named) && named.length > 0) ? "send" : undefined;
  }

  /** The same file handling an invoke has, around one `tools/call`. */
  async #callWithFiles(
    call: ToolCall,
    moves: "export" | "send",
    files: ComputerAppFiles | undefined,
    deadline: number,
    signal: AbortSignal,
    carry: Carry,
  ): Promise<JsonObject | null> {
    if (!this.#options.files)
      throw new ComputerAppError("unsupported", "File movement needs an updated Runner.");
    let refused: JsonObject | null | undefined;
    let staged = false;
    const late = new AbortController();
    const timer = setTimeout(() => {
      late.abort();
    }, deadline - Date.now());
    try {
      const value = await this.#options.files.invoke(
        { arguments: call.params.arguments, ...(files ? { files } : {}) },
        moves,
        {},
        AbortSignal.any([signal, late.signal]),
        async (args, signal, { scratchDirectory }) => {
          staged = true;
          const reply = await carry(
            toolCallMessage({ ...call, params: { ...call.params, arguments: args } }),
            signal,
            scratchDirectory,
          ).catch((error: unknown) => {
            // Kept in the code the Mac gave it, which says whether it happened.
            if (error instanceof ComputerUseBridgeError)
              refused = toolReply(
                call.id,
                { error: { code: error.code, message: error.message } },
                error.message,
                true,
              );
            throw error;
          });
          const answered = ToolValueSchema.safeParse(reply);
          if (!answered.success || ToolRefusalSchema.safeParse(reply).success) {
            refused = reply;
            throw new ComputerAppError("failed", "The tool refused the call.");
          }
          return answered.data.result.structuredContent;
        },
      );
      return toolReply(call.id, value, resultText, false);
    } catch (error) {
      if (refused !== undefined) return refused;
      if (late.signal.aborted && !staged)
        throw new ComputerAppError("failed", computerUseOutOfTimeSentence);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

function rpcError(id: string | number, code: number, message: string): JsonObject {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolReply(
  id: string | number,
  structuredContent: JsonObject[string],
  text: string,
  isError: boolean,
): JsonObject {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      ...(isError ? { isError } : {}),
      content: [{ type: "text", text }],
      structuredContent,
    },
  };
}
