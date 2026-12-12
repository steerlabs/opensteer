/**
 * The Home's side of the plugin host's callbacks: a loopback HTTP server the worker reaches through
 * its `HOME` service, separate from the Home's public app. Every call names an invocation, and the
 * Home answers it only for the invocation it issued, with that invocation's caller, plugin, build
 * and linked accounts: what plugin code passes along grants nothing.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  callbacks,
  wakeControl,
  type WakeRequest,
  type WakeAnswer,
  type Callback,
  type CallbackInput,
  type CallbackOutput,
  type Stamp,
} from "@opensteer/plugin-host/protocol";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";

/** What the Home allowed one plugin invocation: the only authority its capability calls carry. */
export interface HostInvocation {
  readonly id: string;
  /** The person the plugin acts for, or null for the plugin's own background work. */
  readonly caller: string | null;
  readonly plugin: string;
  readonly build: string;
  /** The linked accounts this invocation may use, by account id. */
  readonly links: readonly string[];
}

export interface IssuedInvocation {
  readonly invocation: HostInvocation;
  /** Ends the invocation: every later call naming it is refused. Idempotent. */
  release(): void;
}

/** The invocations the Home has issued and not yet released. */
export class HostInvocations {
  readonly #live = new Map<string, HostInvocation>();
  readonly wake: ((request: WakeRequest) => Promise<WakeAnswer>) | undefined;
  constructor(wake?: (request: WakeRequest) => Promise<WakeAnswer>) {
    this.wake = wake;
  }

  /**
   * Issues an invocation. `id` is given only to reissue one the host already holds, such as the
   * background invocation an activation stored for its alarms; otherwise a fresh one is made.
   */
  issue(grant: Omit<HostInvocation, "id"> & { readonly id?: string }): IssuedInvocation {
    const invocation: HostInvocation = {
      id: grant.id ?? randomUUID(),
      caller: grant.caller,
      plugin: grant.plugin,
      build: grant.build,
      links: [...grant.links],
    };
    if (this.#live.has(invocation.id))
      throw new Error("A plugin host invocation with this id is already live");
    this.#live.set(invocation.id, invocation);
    return {
      invocation,
      release: () => {
        if (this.#live.get(invocation.id) === invocation) this.#live.delete(invocation.id);
      },
    };
  }

  /** The live invocation a call names, only when its plugin and build are the ones issued. */
  resolve(stamp: Stamp): HostInvocation | undefined {
    const invocation = this.#live.get(stamp.invocation);
    return invocation && invocation.plugin === stamp.plugin && invocation.build === stamp.build
      ? invocation
      : undefined;
  }
}

/**
 * One handler per callback of the wire. Each receives the invocation the Home issued, already
 * matched to the call; the server also keeps any account outside its links from reaching it or
 * leaving in an answer.
 */
export type HostCapabilityHandlers = {
  readonly [P in Callback]: (
    call: { readonly invocation: HostInvocation; readonly input: CallbackInput<P> },
    signal: AbortSignal,
  ) => Promise<CallbackOutput<P>>;
};

export interface HostCapabilityServerOptions {
  /** The bearer the worker sends: a fresh one for each launch of the host. */
  readonly token: string;
  readonly invocations: HostInvocations;
  readonly handlers: HostCapabilityHandlers;
  /** Called as each authenticated call starts; the returned function as it ends. */
  readonly onCall?: () => () => void;
  /** A handler's failure. The worker hears only that the Home could not answer. */
  readonly onError?: (path: Callback, error: unknown) => void;
}

export interface HostCapabilityServer {
  readonly port: number;
  close(): Promise<void>;
}

/** Reports carry at most 4 MiB of plugin data; the rest is room for JSON's own escaping. */
const maximumBodyBytes = 8 * 1024 * 1024;

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const notLinked = {
  ok: false,
  error: { reason: "NotLinked", message: "That account is not linked for this call." },
} as const;

async function body(request: IncomingMessage): Promise<unknown> {
  const declared = request.headers["content-length"];
  if (declared !== undefined && Number(declared) > maximumBodyBytes)
    throw new Refusal(413, "Request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > maximumBodyBytes) throw new Refusal(413, "Request body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Refusal(400, "Invalid JSON");
  }
}

function authorized(header: string | undefined, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const linked = (invocation: HostInvocation, accountId: string | undefined) =>
  accountId === undefined || invocation.links.includes(accountId);

/** Runs one callback inside the invocation's authority. */
async function answer<P extends Callback>(
  path: P,
  invocation: HostInvocation,
  input: CallbackInput<P>,
  handlers: HostCapabilityHandlers,
  signal: AbortSignal,
): Promise<CallbackOutput<P>> {
  const handle = handlers[path] as HostCapabilityHandlers[P];
  const call = () => handle({ invocation, input }, signal);
  switch (path) {
    case "/capabilities/accounts/token": {
      const token = input as CallbackInput<"/capabilities/accounts/token">;
      if (token.use.invocation !== invocation.id || token.use.caller !== invocation.caller)
        throw new Refusal(403, "The call does not match its invocation");
      if (!linked(invocation, token.account.accountId)) return notLinked as CallbackOutput<P>;
      const grant = (await call()) as CallbackOutput<"/capabilities/accounts/token">;
      return (
        grant.ok && !linked(invocation, grant.value.accountId) ? notLinked : grant
      ) as CallbackOutput<P>;
    }
    case "/capabilities/accounts/rejected": {
      const rejected = input as CallbackInput<"/capabilities/accounts/rejected">;
      if (
        !linked(invocation, rejected.accountId) ||
        !linked(invocation, rejected.account.accountId)
      )
        return notLinked as CallbackOutput<P>;
      return call();
    }
    case "/capabilities/accounts/list": {
      const list = (await call()) as CallbackOutput<"/capabilities/accounts/list">;
      if (!list.ok) return list as CallbackOutput<P>;
      const accounts = list.value.accounts.filter((a) => linked(invocation, a.accountId));
      return { ok: true, value: { ...list.value, accounts } } as CallbackOutput<P>;
    }
    case "/capabilities/accounts/owners": {
      const owners = (await call()) as CallbackOutput<"/capabilities/accounts/owners">;
      if (!owners.ok) return owners as CallbackOutput<P>;
      const value = owners.value.filter((owner) => linked(invocation, owner.accountId));
      return { ok: true, value } as CallbackOutput<P>;
    }
    default:
      return call();
  }
}

/** Starts the server on an ephemeral loopback port. */
export async function startHostCapabilityServer(
  options: HostCapabilityServerOptions,
): Promise<HostCapabilityServer> {
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "";
    if (path !== "/wake" && !Object.hasOwn(callbacks, path))
      throw new Refusal(404, "Unknown capability");
    if (request.method !== "POST") throw new Refusal(405, "Expected POST");
    if (!authorized(request.headers.authorization, options.token))
      throw new Refusal(401, "Unauthorized");
    const end = options.onCall?.();
    try {
      if (path === "/wake") {
        const parsed = wakeControl.input.safeParse(await body(request));
        if (!parsed.success) throw new Refusal(400, "Invalid wake request");
        // Only the authenticated host can reach this route. A host without an
        // admission service may only reuse a still-live activation grant.
        const result = options.invocations.wake
          ? await options.invocations.wake(parsed.data)
          : { invocation: options.invocations.resolve(parsed.data)?.id ?? null };
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(wakeControl.output.parse(result)));
        return;
      }
      const route = path as Callback;
      const parsed = callbacks[route].input.safeParse(await body(request));
      if (!parsed.success) throw new Refusal(400, "Invalid capability arguments");
      const input = parsed.data as CallbackInput<Callback>;
      const invocation = options.invocations.resolve(input);
      if (!invocation) throw new Refusal(403, "The invocation is not live");
      const abort = new AbortController();
      const closed = () => {
        if (!response.writableFinished) abort.abort(new Error("The plugin host hung up"));
      };
      response.once("close", closed);
      let output: unknown;
      try {
        output = callbacks[route].output.parse(
          await answer(route, invocation, input, options.handlers, abort.signal),
        );
      } catch (error) {
        if (error instanceof Refusal) throw error;
        options.onError?.(route, error);
        throw new Refusal(500, "The Home could not answer the plugin's request");
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(output));
    } finally {
      end?.();
    }
  };
  const server = createServer((request, response) => {
    serve(request, response).catch((error: unknown) => {
      const refusal =
        error instanceof Refusal ? error : new Refusal(400, "The request could not be read");
      if (response.headersSent) response.destroy();
      else
        response
          .writeHead(refusal.status, { "content-type": "application/json", connection: "close" })
          .end(JSON.stringify({ ok: false, error: refusal.message }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeHttpServerNow(server);
    throw new Error("The plugin host's capability server has no address");
  }
  return { port: address.port, close: () => closeHttpServerNow(server) };
}
