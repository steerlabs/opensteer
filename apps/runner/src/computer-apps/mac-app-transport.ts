import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { localToolReadKey, type MacAppLaunch } from "@opensteer/integration-core/local-mcp";
import {
  PluginToolRefusalSchema,
  computerAppMaxTimeoutMs,
  localToolDeadlineKey,
  pluginCallStopTimeoutMs,
} from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { z } from "zod";
import { PluginAppSession, type PluginAppBridge } from "./plugin-app-session.js";

const CallSchema = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.literal("tools/call"),
  params: z.object({
    _meta: z
      .object({
        [localToolDeadlineKey]: z.number().optional(),
        [localToolReadKey]: z.literal(true).optional(),
      })
      .optional(),
  }),
});
const AnswerSchema = z.object({
  id: z.union([z.string(), z.number()]),
  result: PluginToolRefusalSchema.optional().catch(undefined),
});

/**
 * The MCP session of a plugin that is a Mac app.
 *
 * Closing stops every call, and is confirmed only when none of them can still change anything: the
 * app says so for each. One it could not say it for, or whose answer was lost with the connection,
 * keeps the close unconfirmed until that call's deadline, past which the app starts no change. A
 * read changes nothing, so it keeps nothing.
 */
export class MacAppTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #bridge: PluginAppBridge;
  readonly #launch: MacAppLaunch;
  readonly #prepare: boolean;
  readonly #abandoned = new AbortController();
  /** Calls the app has not answered, each with its deadline and what waits for its end. */
  readonly #calls = new Map<
    string | number,
    {
      readonly deadline: number;
      readonly ended: PromiseWithResolvers<void>;
      readonly reads: boolean;
    }
  >();
  #session: PluginAppSession | undefined;
  #unknownUntil = 0;

  /** `prepare`: the app is only put ready on the Mac, and no message goes to it. */
  constructor(bridge: PluginAppBridge, launch: MacAppLaunch, prepare = false) {
    this.#bridge = bridge;
    this.#launch = launch;
    this.#prepare = prepare;
  }

  async start(): Promise<void> {
    this.#session = await PluginAppSession.open(
      this.#bridge,
      { launch: this.#launch, ...(this.#prepare ? { prepare: true as const } : {}) },
      { closed: () => this.#lost(), message: (message) => this.#receive(message) },
      this.#abandoned.signal,
    );
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.#session) throw new Error("The plugin's app is not open.");
    const call = CallSchema.safeParse(message);
    if (call.success) {
      const meta = call.data.params._meta;
      this.#calls.set(call.data.id, {
        deadline: meta?.[localToolDeadlineKey] ?? Date.now() + computerAppMaxTimeoutMs,
        ended: Promise.withResolvers(),
        reads: meta?.[localToolReadKey] === true,
      });
    }
    await this.#session.send(message);
  }

  async close(): Promise<void> {
    this.#abandoned.abort();
    const session = this.#session;
    if (session) {
      const stopping = [...this.#calls].map(async ([requestId, { ended, reads }]) => {
        await session
          .send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })
          .catch(() => undefined);
        if (!reads) await ended.promise;
      });
      await withTimeout(Promise.all(stopping), pluginCallStopTimeoutMs, {
        timeoutError: () => new Error("unanswered"),
      }).catch(() => undefined);
      session.close();
    }
    this.#lost();
    if (Date.now() < this.#unknownUntil)
      throw new Error("A call of this session may still change something on the Mac.");
  }

  #receive(message: Readonly<Record<string, unknown>>): void {
    const answer = AnswerSchema.safeParse(message);
    const call = answer.success ? this.#calls.get(answer.data.id) : undefined;
    if (answer.success && call) {
      this.#calls.delete(answer.data.id);
      if (answer.data.result?.structuredContent.error.code === "outcome-unknown")
        this.#unknownUntil = Math.max(this.#unknownUntil, call.deadline);
      call.ended.resolve();
    }
    this.onmessage?.(message as unknown as JSONRPCMessage);
  }

  /**
   * The connection is gone, and with it what became of every call still on it. With none on it the
   * app only left: it does when it is idle, and Opensteer starts it anew to give it a permission.
   */
  #lost(): void {
    const cut = this.#calls.size > 0;
    for (const { deadline, ended, reads } of this.#calls.values()) {
      if (!reads) this.#unknownUntil = Math.max(this.#unknownUntil, deadline);
      ended.resolve();
    }
    this.#calls.clear();
    this.#session = undefined;
    if (cut) this.onerror?.(new Error("The plugin's app stopped."));
    this.onclose?.();
  }
}
