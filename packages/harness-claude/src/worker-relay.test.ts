import { randomUUID } from "node:crypto";
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  renewSignIn,
  resetSignInRenewalsForTest,
  type HarnessWorkerRelay,
  type SignInRenewalOutcome,
} from "@opensteer/harness";
import {
  claudeRelayFailures,
  claudeRenewalMarginMs,
  startClaudeWorkerRelay,
  type ClaudeSignInRead,
} from "./worker-relay.js";

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly socket: Socket;
}

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => resetSignInRenewalsForTest());
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/**
 * A fake provider: an authentication failure for tokens it was told to
 * reject, a slow SSE stream otherwise. `reply` overrides one response.
 */
async function provider(
  rejected = new Set<string>(),
  reply?: (seen: Seen, response: import("node:http").ServerResponse) => boolean,
) {
  const seen: Seen[] = [];
  const held: (() => void)[] = [];
  const closed: string[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const entry = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body,
        socket: request.socket,
      };
      seen.push(entry);
      response.once("close", () => {
        if (!response.writableFinished) closed.push(request.url ?? "");
      });
      if (reply?.(entry, response)) return;
      const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
      if (rejected.has(token)) {
        response.writeHead(401, { "content-type": "application/json", "request-id": "req_401" });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "OAuth token has expired." },
          }),
        );
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "request-id": "req_ok",
        "anthropic-ratelimit-unified-status": "allowed",
      });
      response.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      // The rest is held until the test has seen the first event arrive.
      held.push(() => {
        response.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        response.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return {
    upstream: new URL(`http://127.0.0.1:${port}`),
    seen,
    closed,
    release: () => held.shift()?.(),
  };
}

async function relay(
  options: Parameters<typeof startClaudeWorkerRelay>[0],
): Promise<HarnessWorkerRelay> {
  const started = await startClaudeWorkerRelay(options);
  cleanups.push(() => started.close());
  return started;
}

function send(
  started: HarnessWorkerRelay,
  options: {
    authorization?: string;
    path?: string;
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
) {
  const method = options.method ?? "POST";
  return fetch(started.url + (options.path ?? "/v1/messages?beta=true"), {
    method,
    headers: {
      authorization:
        options.authorization ?? "Bearer " + started.environment.CLAUDE_CODE_OAUTH_TOKEN,
      "anthropic-beta": "oauth-2025-04-20,claude-code-20250219",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "x-api-key": "should-not-pass",
      ...options.headers,
    },
    ...(method === "POST"
      ? { body: JSON.stringify({ model: "claude-haiku-5-5", stream: true }) }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

const valid = (accessToken: string, expiresAt = Date.now() + 8 * 3_600_000): ClaudeSignInRead => ({
  state: "signed-in",
  credential: { accessToken, expiresAt },
});

const unchanged = async (): Promise<SignInRenewalOutcome> => "unchanged";

it("listens on loopback only and gives the engine only a placeholder and its address", async () => {
  const fake = await provider();
  const started = await relay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
  });
  expect(new URL(started.url).hostname).toBe("127.0.0.1");
  expect(started.environment.ANTHROPIC_BASE_URL).toBe(started.url);
  expect(started.environment.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^opensteer-worker-relay-/u);
  expect(JSON.stringify(started.environment)).not.toContain("real-token");
});

it("refuses any credential but its own placeholder, and any request but the engine's, without contacting the provider", async () => {
  const fake = await provider();
  const read = vi.fn(async () => valid("real-token"));
  const started = await relay({ read, renew: unchanged, upstream: fake.upstream });
  const other = await relay({ read, renew: unchanged, upstream: fake.upstream });
  for (const authorization of [
    "Bearer " + other.environment.CLAUDE_CODE_OAUTH_TOKEN,
    "Bearer real-token",
    "",
  ]) {
    expect((await send(started, { authorization })).status).toBe(401);
  }
  for (const request of [
    { path: "/api/oauth/profile" },
    { path: "/v1/models" },
    { path: "/v1/messages/batches" },
    { path: "/v1/messages?beta=true&other=1" },
    { path: "/v1/messages/../models" },
    { path: "/v1/messages", method: "GET" },
  ]) {
    expect((await send(started, request)).status).toBe(404);
  }
  expect(fake.seen).toHaveLength(0);
  // The two paths Claude Code uses for a turn are served.
  for (const path of ["/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"]) {
    const response = await send(started, { path });
    expect(response.status).toBe(200);
    fake.release();
    await response.text();
  }
  expect(fake.seen.map((request) => request.url)).toEqual([
    "/v1/messages?beta=true",
    "/v1/messages/count_tokens?beta=true",
  ]);
});

it("substitutes the current sign-in, keeps the engine's headers and streams as the provider writes", async () => {
  const fake = await provider();
  const started = await relay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
  });
  const response = await send(started);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("request-id")).toBe("req_ok");
  const reader = response.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  // The first event arrived while the provider still holds the rest.
  expect(first).toContain("message_start");
  fake.release();
  let rest = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    rest += new TextDecoder().decode(chunk.value);
  expect(rest).toContain("message_stop");
  const [request] = fake.seen;
  expect(request?.url).toBe("/v1/messages?beta=true");
  expect(request?.headers.authorization).toBe("Bearer real-token");
  expect(request?.headers["x-api-key"]).toBeUndefined();
  expect(request?.headers["anthropic-beta"]).toBe("oauth-2025-04-20,claude-code-20250219");
  expect(request?.headers["anthropic-version"]).toBe("2023-06-01");
  expect(JSON.parse(request!.body)).toEqual({ model: "claude-haiku-5-5", stream: true });
  expect(started.failure()).toBeUndefined();
});

it("waits for the computer's Claude to renew a sign-in that is nearly over before forwarding, once for concurrent requests", async () => {
  const fake = await provider();
  let current = valid("old-token", Date.now() + 10_000);
  const gate = Promise.withResolvers<void>();
  const start = vi.fn(async () => {
    await gate.promise;
    current = valid("new-token");
  });
  const read = vi.fn(async () => current);
  const key = randomUUID();
  const renew = () =>
    renewSignIn(key, {
      start,
      waitMs: 60_000,
      read: async () => {
        if (current.state !== "signed-in") return undefined;
        const { accessToken, expiresAt } = current.credential;
        return { credential: accessToken, expiresAt };
      },
    });
  const started = await relay({ read, renew, upstream: fake.upstream });
  const responses = Promise.all([send(started), send(started)]);
  // Both requests found the sign-in about to expire before it was renewed.
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  gate.resolve();
  await vi.waitFor(() => expect(fake.seen).toHaveLength(2));
  fake.release();
  fake.release();
  for (const response of await responses) {
    expect(response.status).toBe(200);
    await response.body?.cancel();
  }
  expect(start).toHaveBeenCalledTimes(1);
  expect(fake.seen.map((request) => request.headers.authorization)).toEqual([
    "Bearer new-token",
    "Bearer new-token",
  ]);
});

it("retries once with the renewed sign-in when Claude says the current one failed authentication", async () => {
  const fake = await provider(new Set(["revoked-token"]));
  let current = valid("revoked-token", Date.now() + claudeRenewalMarginMs - 1_000);
  const renew = vi.fn(async (): Promise<SignInRenewalOutcome> => {
    current = valid("renewed-token");
    return "renewed";
  });
  const started = await relay({ read: async () => current, renew, upstream: fake.upstream });
  const response = send(started);
  await vi.waitFor(() => expect(fake.seen).toHaveLength(2));
  fake.release();
  expect((await response).status).toBe(200);
  await (await response).text();
  expect(renew).toHaveBeenCalledTimes(1);
  expect(fake.seen.map((request) => request.headers.authorization)).toEqual([
    "Bearer revoked-token",
    "Bearer renewed-token",
  ]);
});

it("tells Claude refusing a sign-in it had just renewed from one that could not be renewed", async () => {
  const fake = await provider(new Set(["revoked-token", "renewed-token"]));
  let current = valid("revoked-token", Date.now() + claudeRenewalMarginMs - 1_000);
  const started = await relay({
    read: async () => current,
    renew: async () => {
      current = valid("renewed-token");
      return "renewed";
    },
    upstream: fake.upstream,
  });
  const response = await send(started);
  // Nothing a retry could change.
  expect(response.status).toBe(401);
  expect(await response.text()).not.toMatch(/revoked-token|renewed-token/u);
  expect(fake.seen).toHaveLength(2);
  expect(started.failure()).toEqual(claudeRelayFailures.refused);
  expect(started.failure()!.refused).toBe(true);
});

it("never sends a sign-in that has expired, and says so", async () => {
  const fake = await provider();
  const renew = vi.fn(unchanged);
  const started = await relay({
    read: async () => valid("expired-token", Date.now() - 1),
    renew,
    upstream: fake.upstream,
  });
  const response = await send(started);
  expect(response.status).toBe(503);
  await response.text();
  expect(renew).toHaveBeenCalledOnce();
  expect(fake.seen).toHaveLength(0);
  expect(started.failure()).toEqual(claudeRelayFailures.notRenewed);
  // Nothing promises that the same thing works a moment later.
  expect(claudeRelayFailures.notRenewed.message).not.toMatch(/moment|just now|again later/iu);
});

it("sends a Run back to the computer when Claude refuses a sign-in it would not renew yet", async () => {
  const fake = await provider(new Set(["revoked-token"]));
  const renew = vi.fn(unchanged);
  const started = await relay({
    read: async () => valid("revoked-token"),
    renew,
    upstream: fake.upstream,
  });
  const response = await send(started);
  expect(response.status).toBe(401);
  await response.text();
  expect(renew).not.toHaveBeenCalled();
  expect(fake.seen).toHaveLength(1);
  expect(started.failure()).toEqual(claudeRelayFailures.refused);
});

it("passes any other rejection through and renews nothing", async () => {
  const fake = await provider(new Set(), (_seen, response) => {
    response.writeHead(401, { "content-type": "application/json", "request-id": "req_other" });
    response.end(JSON.stringify({ type: "error", error: { type: "permission_error" } }));
    return true;
  });
  const renew = vi.fn(unchanged);
  const started = await relay({
    read: async () => valid("real-token"),
    renew,
    upstream: fake.upstream,
  });
  const response = await send(started);
  expect(response.status).toBe(401);
  expect(response.headers.get("request-id")).toBe("req_other");
  expect(await response.json()).toEqual({ type: "error", error: { type: "permission_error" } });
  expect(renew).not.toHaveBeenCalled();
  expect(started.failure()).toBeUndefined();
});

it("says in its own words that the sign-in could not be renewed, without retrying, and forgets it once a request succeeds", async () => {
  const rejected = new Set(["revoked-token"]);
  const fake = await provider(rejected);
  for (const outcome of ["unchanged", "pending", "cooling"] as const) {
    fake.seen.length = 0;
    const renew = vi.fn(async (): Promise<SignInRenewalOutcome> => outcome);
    const started = await relay({
      read: async () => valid("revoked-token", Date.now() + claudeRenewalMarginMs - 1_000),
      renew,
      upstream: fake.upstream,
    });
    const response = await send(started);
    // Claude retries a 503 on its own; a renewal left running may finish meanwhile.
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      type: "error",
      error: { type: "api_error", message: claudeRelayFailures.notRenewed.message },
    });
    expect(text).not.toContain("revoked-token");
    expect(text).not.toMatch(/sign out|log out|\/login/iu);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(fake.seen).toHaveLength(1);
    expect(started.failure()).toEqual(claudeRelayFailures.notRenewed);
  }
  const started = await relay({
    read: async () => valid("revoked-token", Date.now() + claudeRenewalMarginMs - 1_000),
    renew: unchanged,
    upstream: fake.upstream,
  });
  expect((await send(started)).status).toBe(503);
  rejected.delete("revoked-token");
  const recovered = await send(started);
  expect(recovered.status).toBe(200);
  fake.release();
  await recovered.text();
  expect(started.failure()).toBeUndefined();
});

it("tells a signed-out computer from a sign-in it could not read, without contacting the provider", async () => {
  const fake = await provider();
  const cases = [
    [{ state: "signed-out" }, 401, claudeRelayFailures.signedOut],
    [{ state: "unreadable" }, 503, claudeRelayFailures.unreadable],
  ] as const;
  for (const [read, status, failure] of cases) {
    const started = await relay({
      read: async () => read,
      renew: unchanged,
      upstream: fake.upstream,
    });
    const response = await send(started);
    expect(response.status).toBe(status);
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
      failure.message,
    );
    expect(started.failure()).toEqual(failure);
  }
  expect(fake.seen).toHaveLength(0);
});

it("refuses a body past the limit with a reply that reaches the engine", async () => {
  const fake = await provider();
  const started = await relay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
    limits: { requestBodyBytes: 1024 },
  });
  const body = JSON.stringify({ model: "m", text: "x".repeat(64 * 1024) });
  const response = await fetch(started.url + "/v1/messages?beta=true", {
    method: "POST",
    headers: {
      authorization: "Bearer " + started.environment.CLAUDE_CODE_OAUTH_TOKEN,
      "content-type": "application/json",
    },
    body,
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({
    type: "error",
    error: { type: "request_too_large", message: "Request too large." },
  });
  // The connection stayed whole: the next request on the relay is served.
  const next = await send(started);
  expect(next.status).toBe(200);
  fake.release();
  await next.text();
  expect(fake.seen).toHaveLength(1);
});

it("bounds the requests it serves at once: past the bound one waits, past the queue one is refused", async () => {
  const fake = await provider();
  const limited = (waitingRequests: number) =>
    relay({
      read: async () => valid("real-token"),
      renew: unchanged,
      upstream: fake.upstream,
      limits: { activeRequests: 1, waitingRequests },
    });
  // No queue: a second request while one is served is refused at once.
  const refusing = await limited(0);
  const held = await send(refusing);
  expect(held.status).toBe(200);
  const refused = await send(refusing);
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("1");
  fake.release();
  await held.text();
  // A queue of one: the second waits for the first and is then served.
  const queueing = await limited(1);
  const first = await send(queueing);
  const second = send(queueing);
  await vi.waitFor(() => expect(fake.seen).toHaveLength(2));
  fake.release();
  await first.text();
  await vi.waitFor(() => expect(fake.seen).toHaveLength(3));
  fake.release();
  expect((await second).status).toBe(200);
});

it("cancels the provider's request when the engine goes away", async () => {
  const fake = await provider(new Set(), () => true);
  const started = await relay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
  });
  const engine = new AbortController();
  const response = send(started, { signal: engine.signal });
  await vi.waitFor(() => expect(fake.seen).toHaveLength(1));
  engine.abort();
  await expect(response).rejects.toThrow();
  await vi.waitFor(() => expect(fake.closed).toEqual(["/v1/messages?beta=true"]));
});

it("leaves idle connections for the engine to close, so a reused one is never cut under it", async () => {
  const fake = await provider();
  const started = await relay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  cleanups.push(async () => agent.destroy());
  const once = (served: number) =>
    new Promise<{ headers: IncomingHttpHeaders; socket: Socket }>((resolve, reject) => {
      const request = httpRequest(
        started.url + "/v1/messages?beta=true",
        {
          agent,
          method: "POST",
          headers: { authorization: "Bearer " + started.environment.CLAUDE_CODE_OAUTH_TOKEN },
        },
        (response) => {
          response.resume();
          response.once("end", () =>
            resolve({ headers: response.headers, socket: request.socket! }),
          );
        },
      );
      request.once("error", reject);
      request.end("{}");
      void vi.waitFor(() => expect(fake.seen).toHaveLength(served)).then(() => fake.release());
    });
  const first = await once(1);
  // No idle limit is announced, and none is enforced by the relay.
  expect(first.headers["keep-alive"]).toBeUndefined();
  const second = await once(2);
  expect(second.socket).toBe(first.socket);
});

it("retries once on a fresh connection when the provider closed a reused one as it was sent", async () => {
  let cut = false;
  const fake = await provider(new Set(), (seen, response) => {
    // The second request arrives on the first one's kept-alive connection.
    if (fake.seen.length === 2 && seen.socket === fake.seen[0]!.socket && !cut) {
      cut = true;
      seen.socket.destroy();
      return true;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
    return true;
  });
  const started = await relay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
  });
  expect((await send(started)).status).toBe(200);
  const again = await send(started);
  expect(cut).toBe(true);
  expect(again.status).toBe(200);
  expect(fake.seen).toHaveLength(3);
});

it("stops serving once closed", async () => {
  const fake = await provider();
  const started = await startClaudeWorkerRelay({
    read: async () => valid("real-token"),
    renew: unchanged,
    upstream: fake.upstream,
  });
  await started.close();
  await expect(send(started)).rejects.toThrow();
});
