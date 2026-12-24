import { IMessageAppError, type IMessageAppPort } from "@opensteer/channel-imessage";
import type { MacAppLaunch } from "@opensteer/integration-core/local-mcp";
import {
  imessageResults,
  localToolDeadlineKey,
  type IMessageMethod,
  type IMessageParams,
  type IMessageResult,
} from "@opensteer/protocol";
import { z } from "zod";
import {
  PluginAppClosedError,
  PluginAppSession,
  type PluginAppBridge,
} from "../computer-apps/plugin-app-session.js";

/** Reading `chat.db` and asking Messages its account are quick; a send waits on Messages. */
const readTimeoutMs = 15_000;
const sendTimeoutMs = 45_000;
/** The app answers by the deadline or soon after, unless its answer was lost. */
const graceMs = 6_000;
/** A channel polls every few seconds; a session nothing asks for this long is let go. */
const idleMs = 60_000;

const AnswerSchema = z.union([
  z.object({ id: z.number(), result: z.json() }),
  z.object({
    id: z.number(),
    error: z.object({
      message: z.string().min(1),
      data: z.object({ code: z.string() }).optional(),
    }),
  }),
]);
const RefusalCodeSchema = z.enum([
  "busy",
  "delivery-unconfirmed",
  "outcome-unknown",
  "permission-required",
]);

/** One session with the app, and the requests on it. */
interface AppSession {
  readonly opened: Promise<PluginAppSession>;
  readonly pending: Map<
    number,
    { readonly answer: PromiseWithResolvers<unknown>; readonly sends: boolean }
  >;
  /** Requests that wait for it to open, or for their answer. */
  uses: number;
}

/**
 * The chat channel's own session with Opensteer Messages, opened by its first request and again by
 * the next one after it ended, or after the Mac went to another version of the app.
 */
export class MessagesApp implements IMessageAppPort {
  readonly #bridge: PluginAppBridge;
  #launch: MacAppLaunch | undefined;
  #session: AppSession | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #nextId = 0;

  constructor(bridge: PluginAppBridge) {
    this.#bridge = bridge;
  }

  use(app: MacAppLaunch | undefined): void {
    if (app?.sha256 !== this.#launch?.sha256) this.#letGo();
    this.#launch = app;
  }

  async account(): Promise<IMessageResult<"imessage/account">> {
    return await this.#request("imessage/account", {});
  }

  async poll(params: IMessageParams<"imessage/poll">): Promise<IMessageResult<"imessage/poll">> {
    return await this.#request("imessage/poll", params);
  }

  async send(params: IMessageParams<"imessage/send">): Promise<IMessageResult<"imessage/send">> {
    return await this.#request("imessage/send", params);
  }

  async #request<Method extends IMessageMethod>(
    method: Method,
    params: IMessageParams<Method>,
  ): Promise<IMessageResult<Method>> {
    const sends = method === "imessage/send";
    clearTimeout(this.#idle);
    const session = this.#current();
    session.uses += 1;
    try {
      return await this.#ask(session, method, params, sends);
    } finally {
      session.uses -= 1;
      if (session !== this.#session) close(session);
      else if (!session.uses) {
        // A channel that stopped keeps nothing running.
        this.#idle = setTimeout(() => this.#letGo(), idleMs);
        this.#idle.unref();
      }
    }
  }

  async #ask<Method extends IMessageMethod>(
    { opened, pending }: AppSession,
    method: Method,
    params: IMessageParams<Method>,
    sends: boolean,
  ): Promise<IMessageResult<Method>> {
    const session = await opened.catch((error: unknown) => {
      throw new IMessageAppError(
        "failed",
        error instanceof Error ? error.message : "Messages could not be opened on this Mac.",
      );
    });
    const deadline = Date.now() + (sends ? sendTimeoutMs : readTimeoutMs);
    const id = (this.#nextId += 1);
    const answer = Promise.withResolvers<unknown>();
    pending.set(id, { answer, sends });
    const timer = setTimeout(() => answer.reject(lost(sends)), deadline - Date.now() + graceMs);
    try {
      await session
        .send({
          jsonrpc: "2.0",
          id,
          method,
          params: { ...params, _meta: { [localToolDeadlineKey]: deadline } },
        })
        .catch((error: unknown) =>
          answer.reject(lost(sends && !(error instanceof PluginAppClosedError))),
        );
      const read = imessageResults[method].safeParse(await answer.promise);
      if (!read.success) throw lost(sends);
      return read.data as IMessageResult<Method>;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  #current(): AppSession {
    if (this.#session) return this.#session;
    const launch = this.#launch;
    if (!launch) throw new IMessageAppError("failed", "The Messages plugin is not on this Mac.");
    const pending: AppSession["pending"] = new Map();
    const forget = () => {
      if (this.#session === session) this.#session = undefined;
    };
    const session: AppSession = {
      opened: PluginAppSession.open(
        this.#bridge,
        { channel: "imessage", launch },
        {
          closed: () => {
            forget();
            for (const { answer, sends } of pending.values()) answer.reject(lost(sends));
          },
          message: (message) => receive(pending, message),
        },
      ),
      pending,
      uses: 0,
    };
    this.#session = session;
    // One that did not open is tried again by the next request.
    session.opened.catch(forget);
    return session;
  }

  /** The next request opens another session. This one ends once its last request is answered. */
  #letGo(): void {
    clearTimeout(this.#idle);
    const session = this.#session;
    this.#session = undefined;
    if (session) close(session);
  }
}

/** Ends a session nobody asks any more, unless a request on it is still waiting. */
function close({ opened, uses }: AppSession): void {
  if (!uses) void opened.then((session) => session.close()).catch(() => undefined);
}

function receive(pending: AppSession["pending"], message: Readonly<Record<string, unknown>>): void {
  const answer = AnswerSchema.safeParse(message);
  const asked = answer.success ? pending.get(answer.data.id) : undefined;
  if (!answer.success || !asked) return;
  if ("result" in answer.data) {
    asked.answer.resolve(answer.data.result);
    return;
  }
  const { data, message: sentence } = answer.data.error;
  const code = RefusalCodeSchema.safeParse(data?.code);
  asked.answer.reject(new IMessageAppError(code.success ? code.data : "failed", sentence));
}

/** A reply whose answer never came may have been sent, so it is never a clean failure. */
function lost(maySend: boolean): IMessageAppError {
  return maySend
    ? new IMessageAppError(
        "outcome-unknown",
        "Messages stopped answering; the reply may already have been sent.",
      )
    : new IMessageAppError("failed", "Messages stopped answering.");
}
