import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import type {
  HarnessWorkerRelay,
  HarnessWorkerSignInFailure,
  SignInRenewalOutcome,
} from "@opensteer/harness";

/** The computer's current Claude sign-in, as its own engine last wrote it. */
export interface ClaudeRelayCredential {
  readonly accessToken: string;
  /** Milliseconds since the epoch, when the sign-in says. */
  readonly expiresAt: number | undefined;
}

/** What reading the computer's sign-in found, a half-written file already retried. */
export type ClaudeSignInRead =
  | { readonly state: "signed-in"; readonly credential: ClaudeRelayCredential }
  | { readonly state: "signed-out" }
  | { readonly state: "unreadable" };

export interface ClaudeWorkerRelayOptions {
  /** Reads the computer's sign-in at request time. */
  readonly read: () => Promise<ClaudeSignInRead>;
  /** Has the computer's own Claude renew its sign-in, through the sign-in's one coordinator. */
  readonly renew: () => Promise<SignInRenewalOutcome>;
  /** Defaults to Anthropic's API. Tests use a loopback fake. */
  readonly upstream?: URL;
  readonly now?: () => number;
  /** Told of a request that no Claude started on a worker should make, after it was refused. */
  readonly turnedAway?: (request: "credential" | "path") => void;
  /** Tests lower these. */
  readonly limits?: {
    readonly requestBodyBytes?: number;
    readonly activeRequests?: number;
    readonly waitingRequests?: number;
  };
}

/**
 * Claude renews its own sign-in once less than five minutes of it remain, and
 * not before (measured with 2.1.294 and 2.1.347). Asking it just after that
 * leaves time for several attempts before the sign-in expires.
 */
export const claudeRenewalMarginMs = 5 * 60_000 - 10_000;

/** Whether Claude would renew this sign-in if it were started now. */
export function claudeRenewalDue(
  { expiresAt }: Pick<ClaudeRelayCredential, "expiresAt">,
  now = Date.now(),
  marginMs = claudeRenewalMarginMs,
): boolean {
  return expiresAt !== undefined && expiresAt - now < marginMs;
}

/**
 * The sign-in is renewed ahead of its expiry while a relay is open. A request
 * that still finds it with less than this left waits for that renewal.
 */
const requestMarginMs = 30_000;

/** The run's failure text when the computer's sign-in cannot serve it. Never a credential. */
export const claudeRelayFailures = {
  signedOut: {
    message:
      "Claude Code is not signed in on the computer, so this run on a worker could not use it. Sign in to Claude Code on the computer in Settings → AI, then continue the conversation.",
    signedOut: true,
  },
  notRenewed: {
    message:
      "The computer's Claude Code sign-in expired during this run on a worker, and Claude Code on the computer did not renew it. Continue the conversation to run it on the computer instead. If it fails there too, sign in to Claude Code again in Settings → AI.",
    signedOut: false,
  },
  unreadable: {
    message:
      "Opensteer could not read the computer's Claude Code sign-in just now. Continue the conversation in a moment.",
    signedOut: false,
  },
  refused: {
    message:
      "Claude refused the computer's sign-in for this run on a worker. Continue the conversation to run it on the computer.",
    signedOut: false,
    refused: true,
  },
} satisfies Record<string, HarnessWorkerSignInFailure>;

/** The Messages API's own request limit. */
const requestBodyMaxBytes = 32 * 1024 * 1024;
/** A turn with parallel subagents stays well inside these; anything beyond waits or is refused. */
const activeRequestsMax = 16;
const waitingRequestsMax = 64;
const idleConnectionsMax = 16;
/** A rejection is read whole only to tell an expired sign-in from anything else. */
const rejectionBodyMaxBytes = 64 * 1024;

/**
 * Only what Claude Code sends to its base URL for a turn: the Messages API
 * (captured from 2.1.346) and its token count (named by the same binary).
 */
const relayedPath = /^\/v1\/messages(?:\/count_tokens)?(?:\?beta=true)?$/u;

const anthropicApi = new URL("https://api.anthropic.com");

const hopByHop = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

class ReusedConnectionReset extends Error {}

/**
 * Starts one Run's relay on the computer's loopback. The engine Opensteer
 * starts on the worker is given only `environment`: this relay's address and a
 * placeholder that it alone accepts. Each request is forwarded to the provider
 * over TLS with the computer's current sign-in in place of the placeholder;
 * the request and its streamed response otherwise pass through unchanged.
 */
export async function startClaudeWorkerRelay(
  options: ClaudeWorkerRelayOptions,
): Promise<HarnessWorkerRelay> {
  const placeholder = "opensteer-worker-relay-" + randomBytes(32).toString("base64url");
  const expected = Buffer.from("Bearer " + placeholder);
  const upstream = options.upstream ?? anthropicApi;
  const now = options.now ?? Date.now;
  const bodyMaxBytes = options.limits?.requestBodyBytes ?? requestBodyMaxBytes;
  const activeMax = options.limits?.activeRequests ?? activeRequestsMax;
  const waitingMax = options.limits?.waitingRequests ?? waitingRequestsMax;
  const inFlight = new Set<ClientRequest>();
  const waiting: { readonly admit: (admitted: boolean) => void }[] = [];
  let active = 0;
  let failure: HarnessWorkerSignInFailure | undefined;
  let closed = false;

  // A request waits for a slot before its body is read, so waiting holds no memory.
  const admit = (signal: AbortSignal): Promise<boolean> => {
    if (active < activeMax) {
      active += 1;
      return Promise.resolve(true);
    }
    if (waiting.length >= waitingMax) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const entry = {
        admit: (admitted: boolean) => {
          signal.removeEventListener("abort", leave);
          resolve(admitted);
        },
      };
      const leave = () => {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        resolve(false);
      };
      signal.addEventListener("abort", leave, { once: true });
      waiting.push(entry);
    });
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next.admit(true);
    else active -= 1;
  };

  const unusable = ({ state }: Exclude<ClaudeSignInRead, { state: "signed-in" }>) =>
    state === "signed-out" ? claudeRelayFailures.signedOut : claudeRelayFailures.unreadable;

  const current = async (): Promise<ClaudeRelayCredential | HarnessWorkerSignInFailure> => {
    const signIn = await options.read();
    if (signIn.state !== "signed-in") return unusable(signIn);
    if (!claudeRenewalDue(signIn.credential, now(), requestMarginMs)) return signIn.credential;
    await options.renew();
    const read = await options.read();
    if (read.state === "signed-out") return claudeRelayFailures.signedOut;
    // A sign-in being rewritten is still the one read before, valid until it expires.
    const credential = read.state === "signed-in" ? read.credential : signIn.credential;
    // Claude could only refuse it, so it is not sent.
    return claudeRenewalDue(credential, now(), 0) ? claudeRelayFailures.notRenewed : credential;
  };

  // A rejected sign-in may already have been replaced by the computer's own
  // engine. Otherwise one about to expire is renewed, and the request is
  // retried only with a different one. Claude renews no sign-in that should
  // still be good: refused all the same, it needs the engine on the computer.
  const afterRejection = async (
    rejected: ClaudeRelayCredential,
  ): Promise<ClaudeRelayCredential | HarnessWorkerSignInFailure> => {
    const { accessToken } = rejected;
    const due = claudeRenewalDue(rejected, now());
    let signIn = await options.read();
    if (due && signIn.state === "signed-in" && signIn.credential.accessToken === accessToken) {
      await options.renew();
      signIn = await options.read();
    }
    if (signIn.state !== "signed-in") return unusable(signIn);
    if (signIn.credential.accessToken !== accessToken) return signIn.credential;
    return due ? claudeRelayFailures.notRenewed : claudeRelayFailures.refused;
  };

  const sendOnce = (
    method: string,
    path: string,
    headers: OutgoingHttpHeaders,
    body: Buffer,
    accessToken: string,
    signal: AbortSignal,
  ) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      // Nothing more reaches the provider once the Run has ended.
      if (closed) return reject(new Error("Relay closed"));
      const target = new URL(path, upstream);
      const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(
        target,
        {
          method,
          headers: {
            ...headers,
            authorization: "Bearer " + accessToken,
            "content-length": String(body.length),
          },
          signal,
        },
        resolve,
      );
      inFlight.add(request);
      request.once("close", () => inFlight.delete(request));
      request.once("error", (error: NodeJS.ErrnoException) => {
        // A kept-alive connection the provider closed as it was reused.
        if (request.reusedSocket && error.code === "ECONNRESET" && !signal.aborted)
          reject(new ReusedConnectionReset());
        else reject(error);
      });
      request.end(body);
    });

  const send = async (...args: Parameters<typeof sendOnce>) => {
    try {
      return await sendOnce(...args);
    } catch (error) {
      if (error instanceof ReusedConnectionReset) return sendOnce(...args);
      throw error;
    }
  };

  const fail = (response: ServerResponse, reason: HarnessWorkerSignInFailure) => {
    failure = reason;
    // Claude retries a 503 on its own, which gives a slow renewal time to finish.
    return reason.signedOut || reason.refused
      ? reply(response, 401, "authentication_error", reason.message)
      : reply(response, 503, "api_error", reason.message);
  };

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> => {
    if (!authorized(request.headers.authorization, expected)) {
      options.turnedAway?.("credential");
      return reply(response, 401, "authentication_error", "This relay serves one Run only.");
    }
    const path = request.url ?? "";
    if (request.method !== "POST" || !relayedPath.test(path)) {
      options.turnedAway?.("path");
      return reply(response, 404, "not_found_error", "Not served by the relay.");
    }
    if (!(await admit(signal))) {
      if (signal.aborted) return;
      response.setHeader("retry-after", "1");
      return reply(response, 429, "rate_limit_error", "Too many requests at once.");
    }
    try {
      const body = await readRequestBody(request, bodyMaxBytes);
      if (body === "too-large") {
        return reply(response, 413, "request_too_large", "Request too large.");
      }
      const headers = forwardedHeaders(request.headers);
      let credential = await current();
      if (!("accessToken" in credential)) return fail(response, credential);
      const forward = ({ accessToken }: ClaudeRelayCredential) =>
        send("POST", path, headers, body, accessToken, signal);
      let upstreamResponse = await forward(credential);
      for (let retried = false; upstreamResponse.statusCode === 401; retried = true) {
        const rejection = await readResponseBody(upstreamResponse, rejectionBodyMaxBytes);
        if (!rejection || !authenticationFailure(rejection)) {
          failure = undefined;
          if (!rejection)
            return reply(response, 502, "api_error", "The relay could not reach Claude.");
          response.writeHead(401, responseHeaders(upstreamResponse.headers, rejection));
          response.end(rejection);
          return;
        }
        if (retried) return fail(response, claudeRelayFailures.refused);
        credential = await afterRejection(credential);
        if (!("accessToken" in credential)) return fail(response, credential);
        upstreamResponse = await forward(credential);
      }
      failure = undefined;
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        responseHeaders(upstreamResponse.headers),
      );
      // The engine reads the stream as the provider writes it.
      response.flushHeaders();
      await pipeline(upstreamResponse, response, { signal });
    } finally {
      release();
    }
  };

  const server = createServer((request, response) => {
    // The engine went away: nothing more is asked of the provider for it.
    const disconnected = new AbortController();
    response.once("close", () => {
      if (!response.writableFinished) disconnected.abort();
    });
    handle(request, response, disconnected.signal).catch(() => {
      // Never the provider's or the sign-in's text: only that it failed.
      if (disconnected.signal.aborted) return;
      if (!response.headersSent)
        reply(response, 502, "api_error", "The relay could not reach Claude.");
      else response.destroy();
    });
  });
  // A streamed response may run for as long as the provider streams it.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  // An idle connection is the engine's to close: closing it here could race
  // the engine reusing it. Every connection ends with the Run.
  server.keepAliveTimeout = 0;
  // Idle kept-alive connections count too; past this the engine's own pool is misbehaving.
  server.maxConnections = activeMax + waitingMax + idleConnectionsMax;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  let closing: Promise<void> | undefined;
  return {
    url,
    environment: { ANTHROPIC_BASE_URL: url, CLAUDE_CODE_OAUTH_TOKEN: placeholder },
    failure: () => failure,
    close: () =>
      (closing ??= new Promise<void>((resolve) => {
        closed = true;
        server.close(() => resolve());
        server.closeAllConnections();
        for (const request of inFlight) request.destroy();
        for (const entry of waiting.splice(0)) entry.admit(false);
      })),
  };
}

function authorized(header: string | undefined, expected: Buffer): boolean {
  if (!header) return false;
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Only Claude's own word that the sign-in was not accepted calls for a renewal. */
function authenticationFailure(body: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || !("error" in parsed)) return false;
    const error = parsed.error;
    return (
      typeof error === "object" &&
      error !== null &&
      "type" in error &&
      error.type === "authentication_error"
    );
  } catch {
    return false;
  }
}

/** Everything the engine sent except what names the connection or the credential. */
function forwardedHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || hopByHop.has(name)) continue;
    if (name === "host" || name === "authorization" || name === "x-api-key") continue;
    if (name === "content-length") continue;
    forwarded[name] = value;
  }
  return forwarded;
}

function responseHeaders(headers: IncomingHttpHeaders, body?: Buffer) {
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || hopByHop.has(name)) continue;
    if (body && name === "content-length") continue;
    forwarded[name] = value;
  }
  if (body) forwarded["content-length"] = String(body.length);
  return forwarded;
}

/**
 * Reads the engine's request. Past the limit, the rest is read and dropped,
 * so the connection stays whole for the refusal to reach the engine.
 */
function readRequestBody(
  request: IncomingMessage,
  maximumBytes: number,
): Promise<Buffer | "too-large"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maximumBytes) chunks.length = 0;
      else chunks.push(chunk);
    });
    request.once("end", () => resolve(size > maximumBytes ? "too-large" : Buffer.concat(chunks)));
    request.once("error", reject);
    request.once("close", () => {
      if (!request.complete) reject(new Error("The engine closed its request"));
    });
  });
}

async function readResponseBody(stream: IncomingMessage, maximumBytes: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maximumBytes) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(response: ServerResponse, status: number, type: string, message: string) {
  const body = JSON.stringify({ type: "error", error: { type, message } });
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}
