import websocket from "@fastify/websocket";
import { createId } from "@opensteer/core";
import { agentWorkBinding } from "@opensteer/database";
import { createBrowserSessionId } from "@opensteer/protocol";
import {
  standardCdpMaxPending,
  standardCdpMessageMaxBytes,
} from "@opensteer/protocol/standard-cdp";
import Fastify from "fastify";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { get } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { installPersonalVersionGate } from "../server/host-api-registration.js";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import {
  BrowserCdpAuthorityUnconfirmed,
  BrowserCdpConnectionEnded,
  standardCdpCheckDeadlineMs,
  standardCdpFreshMs,
} from "./browser-service.js";
import {
  registerStandardCdpRoute,
  standardCdpRecheckMs,
  standardCdpUnconfirmedMs,
  type StandardCdpLiveWork,
} from "./standard-cdp-route.js";
import {
  StandardCdpTickets,
  standardCdpConnectPrefix,
  type StandardCdpPoolReservation,
  type StandardCdpTicketClaims,
} from "./standard-cdp-tickets.js";

const claims: StandardCdpTicketClaims = {
  authority: { agentBindingId: `run:${createId("run")}`, ownerId: createId("user") },
  browserSessionId: createBrowserSessionId(),
  mode: "session",
  facts: {
    profileId: null,
    profileBindingId: null,
    runtimeId: "runtime",
    placementKey: "device",
    grantRevision: 7,
    agentConnectionId: "external",
  },
};

function pooledTicket() {
  return {
    target: {
      runnerId: createId("runner"),
      runtimeId: "pool-runtime",
      slotId: "slot",
      instanceId: "pool-instance",
      term: 1,
      epoch: 1,
    },
    release: vi.fn(),
  } satisfies StandardCdpPoolReservation;
}

it("stores only a digest, binds the full claims and admits exactly one concurrent consume", async () => {
  const storage = new Map<string, { claims: StandardCdpTicketClaims; expiresAt: number }>();
  let now = 42_000;
  const tickets = new StandardCdpTickets(() => now, storage);
  const ticket = tickets.issue({
    ...claims,
    authority: { ...claims.authority, environmentId: createId("environment") },
  });
  expect(Buffer.from(ticket, "base64url")).toHaveLength(32);
  expect([...storage.entries()]).toEqual([
    [createHash("sha256").update(ticket).digest("hex"), { claims, expiresAt: 102_000 }],
  ]);
  expect(JSON.stringify([...storage])).not.toContain(ticket);
  const attempts = await Promise.all(
    [1, 2].map(async () => {
      await Promise.resolve();
      return tickets.consume(ticket);
    }),
  );
  expect(attempts).toEqual([claims, undefined]);
  const expiring = tickets.issue({ ...claims, ttl: 100 });
  now += 100;
  expect(tickets.consume(expiring)).toBeUndefined();
  expect(() => tickets.issue({ ...claims, ttl: 300_001 })).toThrow("five minutes");
  const revoked = tickets.issue(claims);
  tickets.revoke(claims.authority.agentBindingId);
  expect(tickets.consume(revoked)).toBeUndefined();
});

it("releases an unconsumed pooled CDP ticket on expiry and on a binding cut", async () => {
  vi.useFakeTimers();
  const tickets = new StandardCdpTickets();
  const expired = pooledTicket();
  const revoked = pooledTicket();
  const expiration = tickets.issue({ ...claims, ttl: 20 }, expired);
  const cut = tickets.issue(claims, revoked);
  await vi.advanceTimersByTimeAsync(20);
  expect(tickets.consumeForUpgrade(expiration)).toBeUndefined();
  expect(expired.release).toHaveBeenCalledOnce();
  tickets.revoke(claims.authority.agentBindingId);
  expect(tickets.consumeForUpgrade(cut)).toBeUndefined();
  expect(revoked.release).toHaveBeenCalledOnce();
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(liveWork?: StandardCdpLiveWork) {
  const tickets = new StandardCdpTickets();
  const runtime = new AbortController();
  const received = Promise.withResolvers<Buffer>();
  const admitted = Promise.withResolvers<void>();
  const send = vi.fn(async (frame: Buffer) => received.resolve(frame));
  const reauthorize = vi.fn(async () => {});
  let read: ((frame: Buffer) => void) | undefined;
  const attach = vi.fn(
    async (
      _claims: StandardCdpTicketClaims,
      signal: AbortSignal,
      _admission?: AbortSignal,
      _pool?: StandardCdpPoolReservation,
    ) => {
      admitted.resolve();
      signal.addEventListener("abort", () => runtime.abort(), { once: true });
      return {
        signal: runtime.signal,
        mode: "session" as const,
        settled: runtime.signal.aborted
          ? Promise.resolve()
          : new Promise<void>((resolve) =>
              runtime.signal.addEventListener("abort", () => resolve(), { once: true }),
            ),
        reauthorize,
        send,
        onFrame: (listener: (frame: Buffer) => void) => {
          read = listener;
        },
        close: () => runtime.abort(),
      };
    },
  );
  const app = Fastify();
  installPersonalVersionGate(app);
  installHostHttpBoundary(app);
  await app.register(websocket, { options: { maxPayload: standardCdpMessageMaxBytes } });
  registerStandardCdpRoute(
    app,
    { standardCdpTickets: tickets, attachStandardCdpForAgent: attach },
    liveWork,
  );
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const sockets: WebSocket[] = [];
  cleanup.push(async () => {
    for (const socket of sockets) socket.terminate();
    await app.close();
  });
  const connect = async (token = tickets.issue(claims)) => {
    const socket = new WebSocket(
      `${address.replace(/^http/u, "ws")}${standardCdpConnectPrefix}${token}`,
      { headers: { origin: "https://other.invalid", cookie: "ambient=ignored" } },
    );
    sockets.push(socket);
    await once(socket, "open");
    return socket;
  };
  return {
    address,
    app,
    connect,
    tickets,
    attach,
    send,
    reauthorize,
    runtime,
    received,
    admitted,
    emit: (frame: Buffer) => read?.(frame),
  };
}

it("counts a connected agent's connection as work only once the browser admits it, by that browser, and releases it once", async () => {
  const released = vi.fn();
  const opened = vi.fn((_binding: string, _browser: string | null) => released);
  const f = await fixture({ note: vi.fn(), connectionOpened: opened });
  const binding = agentWorkBinding(createId("agentConnection"), 1);
  const profileId = "bpr_00000000-0000-4000-8000-000000000001";
  const session: StandardCdpTicketClaims = {
    ...claims,
    authority: { ...claims.authority, agentBindingId: binding },
    facts: { ...claims.facts, profileId: profileId as never },
  };
  // A refused attachment never reached the browser: no work, however long the socket stays.
  f.attach.mockRejectedValueOnce(new Error("Browser attachment refused."));
  const refused = await f.connect(f.tickets.issue(session));
  await vi.waitFor(() => expect(f.attach).toHaveBeenCalledOnce());
  const gone = once(refused, "close");
  refused.close();
  await gone;
  expect(opened).not.toHaveBeenCalled();
  // An admitted one is the agent's work on that browser until the relay ends, released once.
  const socket = await f.connect(f.tickets.issue(session));
  await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
  expect(opened).toHaveBeenCalledWith(binding, `browser-profile:${profileId}`);
  expect(released).not.toHaveBeenCalled();
  const closed = once(socket, "close");
  socket.close();
  await closed;
  await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
  f.runtime.abort();
  expect(released).toHaveBeenCalledOnce();
});

it("transfers the same pooled reservation into the upgrade and keeps it during pending attach cleanup", async () => {
  const f = await fixture();
  const hold = pooledTicket();
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  f.attach.mockImplementationOnce(async (_claims, signal, _admission, reserve) => {
    expect(reserve).toBe(hold);
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    entered.resolve();
    try {
      await finish.promise;
      signal.throwIfAborted();
      throw new Error("Expected the upgrading client to close.");
    } finally {
      reserve!.release();
      released.resolve();
    }
  });
  const ticket = f.tickets.issue(claims, hold);
  const socket = await f.connect(ticket);
  try {
    await entered.promise;
    socket.send('{"id":1,"method":"Browser.getVersion"}');
    await expect(f.connect(ticket)).rejects.toThrow("Unexpected server response: 401");
    const closed = once(socket, "close");
    socket.close();
    await Promise.all([closed, cancelled.promise]);
    expect(hold.release).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    await released.promise;
  }
  expect(hold.release).toHaveBeenCalledOnce();
});

it("releases a pooled reservation when the WebSocket upgrade fails", async () => {
  const f = await fixture();
  const hold = pooledTicket();
  const ticket = f.tickets.issue(claims, hold);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = get(
      new URL(`${standardCdpConnectPrefix}${ticket}`, f.address),
      {
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "invalid-key",
          "sec-websocket-version": "13",
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      },
    );
    request.on("error", reject);
  });
  expect(status).toBe(400);
  await vi.waitFor(() => expect(hold.release).toHaveBeenCalledOnce());
  expect(f.attach).not.toHaveBeenCalled();
});

it("releases the pooled reservation on upgrade capacity refusal", async () => {
  const f = await fixture();
  for (let n = 0; n < 4; n++) await f.connect();
  const hold = pooledTicket();
  const socket = await f.connect(f.tickets.issue(claims, hold));
  expect((await once(socket, "close"))[0]).toBe(1013);
  expect(hold.release).toHaveBeenCalledOnce();
  expect(f.attach).toHaveBeenCalledTimes(4);
});

it("relays original text and refuses replay even with ambient credentials", async () => {
  const f = await fixture();
  const ticket = f.tickets.issue(claims);
  const socket = await f.connect(ticket);
  const command = '{ "id": 41, "method":"Browser.getVersion" }';
  socket.send(command);
  expect(String(await f.received.promise)).toBe(command);
  expect(f.attach.mock.calls[0]?.[0]).toEqual(claims);
  const answer = once(socket, "message");
  const response = '{ "id":41, "result":{ "empty": true } }';
  f.emit(Buffer.from(response));
  expect(String((await answer)[0])).toBe(response);
  await expect(f.connect(ticket)).rejects.toThrow("Unexpected server response: 401");
  const responseHttp = await f.app.inject({
    method: "GET",
    url: `${standardCdpConnectPrefix}${ticket}`,
  });
  expect(responseHttp.statusCode).toBe(426);
  expect(responseHttp.body).not.toContain(ticket);
});

it("delivers an admission refusal on the first CDP request before closing", async () => {
  const f = await fixture();
  f.attach.mockRejectedValueOnce(
    new BrowserCdpConnectionEnded("This task does not have access to that browser tab."),
  );
  const socket = await f.connect();
  const message = once(socket, "message");
  const closed = once(socket, "close");
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  expect(JSON.parse(String((await message)[0]))).toEqual({
    id: 1,
    error: { code: -32000, message: "This task does not have access to that browser tab." },
  });
  expect((await closed)[0]).toBe(1008);
});

it.each([
  { count: standardCdpMaxPending + 1, byteSize: 0 },
  { count: 3, byteSize: 6 * 1024 * 1024 },
])("bounds requests on a slow runtime ($count messages)", async ({ count, byteSize }) => {
  const f = await fixture();
  const handedOff = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  f.send.mockImplementation(async () => {
    handedOff.resolve();
    await gate.promise;
  });
  const socket = await f.connect();
  const closed = once(socket, "close");
  const expression = "x".repeat(byteSize);
  const command = (id: number) =>
    JSON.stringify({ id, method: "Runtime.evaluate", params: { expression } });
  socket.send(command(0));
  await handedOff.promise;
  for (let id = 1; id < count; id++) socket.send(command(id));
  expect((await closed)[0]).toBe(1013);
  gate.resolve();
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.runtime.signal.aborted).toBe(true);
});

it("bounds output waiting for an authority check or a slow client", async () => {
  const f = await fixture();
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  const gate = Promise.withResolvers<void>();
  f.reauthorize.mockReturnValue(gate.promise);
  const closed = once(socket, "close");
  const frame = Buffer.from(
    JSON.stringify({ method: "Test.notice", params: { content: "x".repeat(6 * 1024 * 1024) } }),
  );
  for (let index = 0; index < 3; index++) f.emit(frame);
  expect((await closed)[0]).toBe(1013);
  gate.resolve();
});

it("caps queued writes to a client that stops reading", async () => {
  const f = await fixture();
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  const closed = once(socket, "close");
  const ended = Promise.withResolvers<void>();
  f.runtime.signal.addEventListener("abort", () => ended.resolve(), { once: true });
  socket.pause();
  const frame = Buffer.from(
    JSON.stringify({
      method: "Test.notice",
      params: { content: "x".repeat(6 * 1024 * 1024) },
    }),
  );
  for (let index = 0; index < 3; index++) f.emit(frame);
  await ended.promise;
  socket.resume();
  expect((await closed)[0]).toBe(1013);
});

it("refuses a wire message above eight MiB before runtime handoff", async () => {
  const f = await fixture();
  const socket = await f.connect();
  const closed = once(socket, "close");
  socket.send(
    JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression: "x".repeat(standardCdpMessageMaxBytes) },
    }),
  );
  expect((await closed)[0]).toBe(1009);
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["runtime", "client", "idle recheck", "event recheck", "expiry"] as const)(
  "ends on %s",
  async (reason) => {
    const f = await fixture();
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    const ticket = f.tickets.issue({
      ...claims,
      authority: { ...claims.authority, expiresAt: Date.now() + 20_000 },
    });
    const socket = await f.connect(ticket);
    socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    await f.received.promise;
    const closed = once(socket, "close");
    const ended = Promise.withResolvers<void>();
    f.runtime.signal.addEventListener("abort", () => ended.resolve(), { once: true });
    if (reason === "client") socket.close(1000);
    else if (reason === "runtime") f.runtime.abort();
    else if (reason === "expiry") await vi.advanceTimersByTimeAsync(20_000);
    else {
      f.reauthorize.mockRejectedValue(new BrowserCdpConnectionEnded("ended"));
      if (reason === "idle recheck") await vi.advanceTimersByTimeAsync(standardCdpRecheckMs);
      else {
        f.emit(Buffer.from('{ "method": "Runtime.bindingCalled" }'));
        // A refusal takes effect at the next check, within the authority's freshness window.
        await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
      }
    }
    expect((await closed)[0]).toBe(reason === "client" || reason === "runtime" ? 1000 : 1008);
    await ended.promise;
    expect(f.runtime.signal.aborted).toBe(true);
  },
);

it("ends a connection whose store stops answering once its authority has gone unconfirmed, and passes nothing meanwhile", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  f.reauthorize.mockReturnValue(new Promise<void>(() => {}));
  // Stale: no check has answered since the last positive one, older than its window.
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  const sent = f.send.mock.calls.length;
  const closed = once(socket, "close");
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "1" } }));
  await vi.advanceTimersByTimeAsync(standardCdpUnconfirmedMs - standardCdpRecheckMs);
  expect(f.runtime.signal.aborted).toBe(false);
  // Unconfirmed: the command waits; nothing reaches the browser.
  expect(f.send.mock.calls.length).toBe(sent);
  await vi.advanceTimersByTimeAsync(2 * standardCdpRecheckMs);
  const [code, reason] = await closed;
  expect(code).toBe(1008);
  expect(String(reason)).toBe("Browser authority could not be confirmed");
  expect(f.send.mock.calls.length).toBe(sent);
  expect(f.runtime.signal.aborted).toBe(true);
});

it("keeps a working connection whose authority checks go unanswered for a while (a Home under load), sending each frame only once one answers", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  // Every check times out for five seconds: unanswered, never refused.
  let answering = false;
  f.reauthorize.mockImplementation(() =>
    answering ? Promise.resolve() : new Promise<void>(() => {}),
  );
  // Stale: no check has answered since the last positive one, older than its window.
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  const sent = f.send.mock.calls.length;
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } }));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.runtime.signal.aborted).toBe(false);
  expect(f.send.mock.calls.length).toBe(sent);
  answering = true;
  // The check in flight times out at its deadline; the next one answers.
  await vi.advanceTimersByTimeAsync(standardCdpCheckDeadlineMs + standardCdpRecheckMs);
  await vi.waitFor(() => expect(f.send.mock.calls.length).toBe(sent + 1));
  expect(JSON.parse(String(f.send.mock.calls.at(-1)![0]))).toMatchObject({ id: 2 });
  // And it stays: well past the bound, while the checks answer again.
  await vi.advanceTimersByTimeAsync(2 * standardCdpUnconfirmedMs);
  expect(f.runtime.signal.aborted).toBe(false);
  expect(socket.readyState).toBe(WebSocket.OPEN);
});

it("passes nothing in either direction between an unanswered check and the next positive one, then delivers each held frame once, in order", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  const toAgent: string[] = [];
  socket.on("message", (data) => toAgent.push(String(data)));
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  const toBrowser = () =>
    f.send.mock.calls.slice(1).map(([frame]) => JSON.parse(String(frame)) as { id: number });
  // A check is in flight when frames arrive in both directions; it never answers.
  let answering = false;
  f.reauthorize.mockImplementation(() =>
    answering ? Promise.resolve() : new Promise<void>(() => {}),
  );
  // Stale: no check has answered since the last positive one, older than its window.
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } }));
  f.emit(Buffer.from('{ "method": "Page.one" }'));
  await vi.advanceTimersByTimeAsync(standardCdpRecheckMs);
  socket.send(JSON.stringify({ id: 3, method: "Runtime.evaluate", params: { expression: "3" } }));
  f.emit(Buffer.from('{ "method": "Page.two" }'));
  await vi.advanceTimersByTimeAsync(standardCdpRecheckMs);
  expect(toBrowser()).toEqual([]);
  expect(toAgent.filter((text) => text.includes("Page."))).toEqual([]);
  // Then the store fails at once without an answer (a dropped connection to it), so the frames
  // wait out a retry with no check in flight.
  f.reauthorize.mockImplementation(() =>
    answering
      ? Promise.resolve()
      : Promise.reject(new DOMException("The store did not answer.", "TimeoutError")),
  );
  // Stale: no check has answered since the last positive one, older than its window.
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  await vi.advanceTimersByTimeAsync(2 * standardCdpRecheckMs);
  expect(toBrowser()).toEqual([]);
  expect(toAgent.filter((text) => text.includes("Page."))).toEqual([]);
  // It answers again while the earlier frames wait out that retry: a frame arriving now starts its
  // own check, which answers at once, and still waits for the frames before it.
  answering = true;
  f.emit(Buffer.from('{ "method": "Page.three" }'));
  socket.send(JSON.stringify({ id: 4, method: "Runtime.evaluate", params: { expression: "4" } }));
  await vi.advanceTimersByTimeAsync(standardCdpCheckDeadlineMs + standardCdpRecheckMs);
  await vi.waitFor(() => {
    expect(toBrowser().map(({ id }) => id)).toEqual([2, 3, 4]);
    expect(toAgent.filter((text) => text.includes("Page."))).toHaveLength(3);
  });
  expect(toAgent.map((text) => (JSON.parse(text) as { method?: string }).method)).toEqual([
    "Page.one",
    "Page.two",
    "Page.three",
  ]);
  await vi.advanceTimersByTimeAsync(2 * standardCdpRecheckMs);
  expect(toBrowser().map(({ id }) => id)).toEqual([2, 3, 4]);
  expect(toAgent).toHaveLength(3);
  expect(socket.readyState).toBe(WebSocket.OPEN);
});

it("ends at the first refusal after checks that went unanswered, with nothing passed", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  const toAgent: string[] = [];
  socket.on("message", (data) => toAgent.push(String(data)));
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  const sent = f.send.mock.calls.length;
  f.reauthorize.mockImplementation(() => new Promise<void>(() => {}));
  // Stale: no check has answered since the last positive one, older than its window.
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } }));
  f.emit(Buffer.from('{ "method": "Page.one" }'));
  await vi.advanceTimersByTimeAsync(3 * standardCdpRecheckMs);
  expect(f.runtime.signal.aborted).toBe(false);
  const closed = once(socket, "close");
  // The grant is revoked: the next check that answers, refuses.
  f.reauthorize.mockRejectedValue(new BrowserCdpConnectionEnded("ended"));
  // Once the check in flight times out, the next one is refused: the connection ends at once.
  await vi.advanceTimersByTimeAsync(standardCdpCheckDeadlineMs + standardCdpRecheckMs);
  const [code] = await closed;
  expect(code).toBe(1008);
  expect(f.runtime.signal.aborted).toBe(true);
  expect(f.send.mock.calls.length).toBe(sent);
  expect(toAgent).toEqual([]);
});

describe("the close names its cause on every path", () => {
  const open = async () => {
    const f = await fixture();
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
    });
    const socket = await f.connect();
    socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    await f.received.promise;
    return { f, socket, closed: once(socket, "close") };
  };

  it("a frame from the browser, waiting while no check answers: could not be confirmed", async () => {
    const { f, closed } = await open();
    f.reauthorize.mockImplementation(() => new Promise<void>(() => {}));
    // Stale: no check has answered since the last positive one, older than its window.
    await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
    f.emit(Buffer.from('{ "method": "Page.one" }'));
    await vi.advanceTimersByTimeAsync(standardCdpUnconfirmedMs + standardCdpRecheckMs);
    expect(String((await closed)[1])).toBe("Browser authority could not be confirmed");
  });

  it("a frame from the browser, refused: authority ended", async () => {
    const { f, closed } = await open();
    f.reauthorize.mockRejectedValue(new BrowserCdpConnectionEnded("ended"));
    f.emit(Buffer.from('{ "method": "Page.one" }'));
    await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
    expect(String((await closed)[1])).toBe("Browser authority ended");
  });

  it.each([
    [
      "unconfirmed past its bound",
      () => new BrowserCdpAuthorityUnconfirmed(),
      "Browser authority could not be confirmed",
    ],
    ["refused", () => new BrowserCdpConnectionEnded("ended"), "Browser authority ended"],
    [
      "lost by the runtime",
      () => new Error("The runtime went away."),
      "Browser authority or runtime ended",
    ],
  ] as const)(
    "a command whose check in the browser service is %s",
    async (_cause, error, reason) => {
      const { f, socket, closed } = await open();
      f.send.mockRejectedValueOnce(error());
      socket.send(
        JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } }),
      );
      expect(String((await closed)[1])).toBe(reason);
    },
  );
});

it("asks one check at a time for every frame waiting on an unanswered authority", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  f.reauthorize.mockClear();
  f.reauthorize.mockImplementation(() =>
    Promise.reject(new DOMException("The store did not answer.", "TimeoutError")),
  );
  // Stale: no check has answered since the last positive one, older than its window.
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  for (let index = 0; index < 100; index++) f.emit(Buffer.from(`{ "method": "Page.e${index}" }`));
  await vi.advanceTimersByTimeAsync(5_000);
  // One retry loop (every 250 ms) and the once-a-second recheck: about 25 checks in 5 s, not 100
  // frames' worth of loops.
  expect(f.reauthorize.mock.calls.length).toBeLessThanOrEqual(30);
  expect(socket.readyState).toBe(WebSocket.OPEN);
});

it("holds a busy page's events while no check answers, never cut by their count: only the unconfirmed bound ends it", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  f.reauthorize.mockImplementation(() => new Promise<void>(() => {}));
  const closed = once(socket, "close");
  const event = Buffer.from(
    JSON.stringify({
      method: "Runtime.consoleAPICalled",
      params: { type: "log", args: [{ type: "string", value: "x".repeat(200) }], timestamp: 1 },
    }),
  );
  let reason: string | undefined;
  void closed.then(([, why]) => (reason = String(why)));
  // 300 events a second until the connection ends: about 5,000 waiting, far past 128.
  for (let ms = 0; ms < standardCdpUnconfirmedMs + 5_000 && reason === undefined; ms += 1_000) {
    for (let index = 0; index < 300; index++) f.emit(event);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  const [code] = await closed;
  expect(code).toBe(1008);
  expect(reason).toBe("Browser authority could not be confirmed");
});

it("ends a connection whose events waiting on an unanswered authority pass the byte bound", async () => {
  const f = await fixture();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await f.received.promise;
  f.reauthorize.mockImplementation(() => new Promise<void>(() => {}));
  await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
  const closed = once(socket, "close");
  // A heavy page: one-MiB frames (a large response body, a screenshot).
  const event = Buffer.from(
    JSON.stringify({ method: "Page.screencastFrame", params: { data: "x".repeat(1024 * 1024) } }),
  );
  let sent = 0;
  let reason: string | undefined;
  void closed.then(([, why]) => (reason = String(why)));
  for (; sent < 40 && reason === undefined; sent++) {
    f.emit(event);
    await vi.advanceTimersByTimeAsync(10);
  }
  const [code] = await closed;
  expect(code).toBe(1013);
  expect(sent).toBeLessThanOrEqual(20);
});

describe("an authority fresh from the periodic recheck", () => {
  const open = async () => {
    const f = await fixture();
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
    });
    const socket = await f.connect();
    const toAgent: string[] = [];
    socket.on("message", (data) => toAgent.push(String(data)));
    socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    await f.received.promise;
    const toBrowser = () => f.send.mock.calls.length - 1;
    return { f, socket, toAgent, toBrowser };
  };

  it("lets a busy connection's frames pass unasked: it asks the store no more than an idle one", async () => {
    const { f, socket, toAgent, toBrowser } = await open();
    await vi.advanceTimersByTimeAsync(standardCdpRecheckMs);
    f.reauthorize.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    const idle = f.reauthorize.mock.calls.length;
    f.reauthorize.mockClear();
    for (let tick = 0; tick < 50; tick++) {
      socket.send(
        JSON.stringify({ id: 10 + tick, method: "Runtime.evaluate", params: { expression: "1" } }),
      );
      f.emit(Buffer.from(`{ "method": "Page.e${tick}" }`));
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.waitFor(() => expect(toBrowser()).toBe(50));
    expect(toAgent.filter((text) => text.includes("Page.e"))).toHaveLength(50);
    expect(f.reauthorize.mock.calls.length).toBeLessThanOrEqual(idle + 1);
  });

  it.each([900, 1_500, 3_400])(
    "delivers a busy page's events in full while every check takes %i ms to answer",
    async (answerMs) => {
      const { f, socket, toAgent } = await open();
      // A Home under load: each check answers late. Up to about a second, a check begins every
      // second and the last positive one is never older than the window, so nothing waits;
      // slower, events wait between answers, bounded by their bytes, not by their count.
      const answers: { readonly at: number; readonly answer: () => void }[] = [];
      const release = () => {
        for (const due of answers.filter(({ at }) => at <= Date.now())) {
          answers.splice(answers.indexOf(due), 1);
          due.answer();
        }
      };
      f.reauthorize.mockImplementation(
        () =>
          new Promise<void>((answer) => {
            answers.push({ at: Date.now() + answerMs, answer });
          }),
      );
      const event = Buffer.from('{ "method": "Runtime.consoleAPICalled", "params": {} }');
      for (let ms = 0; ms < 5_400; ms += 100) {
        for (let index = 0; index < 30; index++) f.emit(event);
        await vi.advanceTimersByTimeAsync(100);
        release();
      }
      // The page stops; the checks still in flight answer, and every waiting event is delivered.
      for (let ms = 0; ms < 10_000 && answers.length > 0; ms += 100) {
        await vi.advanceTimersByTimeAsync(100);
        release();
      }
      await vi.waitFor(() =>
        expect(toAgent.filter((text) => text.includes("consoleAPICalled"))).toHaveLength(1_620),
      );
      expect(socket.readyState).toBe(WebSocket.OPEN);
    },
  );

  it("holds every frame once the last positive check is older than its window", async () => {
    const { f, socket, toAgent, toBrowser } = await open();
    f.reauthorize.mockImplementation(() => new Promise<void>(() => {}));
    // Within the window of the last positive check: still passes.
    socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } }));
    await vi.waitFor(() => expect(toBrowser()).toBe(1));
    await vi.advanceTimersByTimeAsync(standardCdpFreshMs);
    // Past it, with no check answering: nothing passes in either direction.
    socket.send(JSON.stringify({ id: 3, method: "Runtime.evaluate", params: { expression: "3" } }));
    f.emit(Buffer.from('{ "method": "Page.late" }'));
    await vi.advanceTimersByTimeAsync(standardCdpRecheckMs * 2);
    expect(toBrowser()).toBe(1);
    expect(toAgent.filter((text) => text.includes("Page.late"))).toEqual([]);
  });

  it("passes nothing after a refusal, even within the window of the last positive check", async () => {
    const { f, socket, toAgent, toBrowser } = await open();
    const closed = once(socket, "close");
    f.reauthorize.mockRejectedValue(new BrowserCdpConnectionEnded("ended"));
    // The periodic recheck is refused: the connection ends at once.
    await vi.advanceTimersByTimeAsync(standardCdpRecheckMs / 2);
    socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: { expression: "2" } }));
    f.emit(Buffer.from('{ "method": "Page.after" }'));
    expect(String((await closed)[1])).toBe("Browser authority ended");
    await vi.advanceTimersByTimeAsync(standardCdpRecheckMs);
    expect(toBrowser()).toBe(0);
    expect(toAgent).toEqual([]);
  });
});

it("aborts stalled admission while another websocket can attach", async () => {
  const f = await fixture();
  const initial = Promise.withResolvers<AbortSignal>();
  f.attach.mockImplementationOnce(async (_claims, _signal, admission) => {
    if (!admission) throw new Error("Missing admission deadline.");
    initial.resolve(admission);
    return new Promise<never>(() => {});
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const stalled = await f.connect();
  const admission = await initial.promise;
  const refusal = once(stalled, "message");
  const closed = once(stalled, "close");
  stalled.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  const other = await f.connect();
  other.send(JSON.stringify({ id: 2, method: "Browser.getVersion" }));
  await f.received.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(admission.aborted).toBe(true);
  expect(JSON.parse(String((await refusal)[0]))).toEqual({
    id: 1,
    error: { code: -32000, message: "Browser attachment admission timed out." },
  });
  expect((await closed)[0]).toBe(1008);
  expect(other.readyState).toBe(WebSocket.OPEN);
});

it("caps live websocket attachments per binding and bounds a peer that ignores close", async () => {
  const f = await fixture();
  const sockets = await Promise.all([f.connect(), f.connect(), f.connect(), f.connect()]);
  const extra = await f.connect();
  expect((await once(extra, "close"))[0]).toBe(1013);
  expect(f.attach).toHaveBeenCalledTimes(4);
  const blocked = sockets[0]!;
  const closed = once(blocked, "close");
  const serverClosed = Promise.all(
    [...f.app.websocketServer.clients].map((socket) => once(socket, "close")),
  );
  blocked.pause();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  f.runtime.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  await serverClosed;
  blocked.resume();
  expect((await closed)[0]).toBe(1000);
  await expect(f.connect()).resolves.toBeInstanceOf(WebSocket);
});

it("limits a connection's page auto-attach for a runtime of any version, and refuses a nested one", async () => {
  const f = await fixture();
  const socket = await f.connect();
  const replies: Record<string, unknown>[] = [];
  socket.on("message", (data) => replies.push(JSON.parse(String(data)) as Record<string, unknown>));
  socket.send(
    JSON.stringify({
      id: 7,
      method: "Target.sendMessageToTarget",
      params: {
        sessionId: "child",
        message: JSON.stringify({
          id: 1,
          method: "Target.setAutoAttach",
          params: { autoAttach: true, waitForDebuggerOnStart: true },
        }),
      },
      sessionId: "page",
    }),
  );
  socket.send(
    JSON.stringify({
      id: 8,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId: "page",
    }),
  );
  expect(JSON.parse(String(await f.received.promise))).toEqual({
    id: 8,
    method: "Target.setAutoAttach",
    params: {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
    },
    sessionId: "page",
  });
  expect(f.send).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(replies).toContainEqual({
      id: 7,
      sessionId: "page",
      error: {
        code: -32000,
        message:
          "A connected agent sends Target.setAutoAttach to the page itself, not inside Target.sendMessageToTarget.",
      },
    }),
  );
});

it("refuses a nested message that is not a JSON string of one command, for a connection and the person's own agent", async () => {
  const shapes = [
    ['{"id":1,"method":"Page.crash","params":{}}'],
    { id: 1, method: "Page.crash", params: {} },
    '{"id":1,"method":',
    '{"id":1,"method":["Page.crash"]}',
  ];
  for (const agentConnectionId of ["external", null]) {
    const f = await fixture();
    const socket = await f.connect(
      f.tickets.issue({ ...claims, facts: { ...claims.facts, agentConnectionId } }),
    );
    const replies: Record<string, unknown>[] = [];
    socket.on("message", (data) =>
      replies.push(JSON.parse(String(data)) as Record<string, unknown>),
    );
    for (const [index, message] of shapes.entries())
      socket.send(
        JSON.stringify({
          id: index + 1,
          method: "Target.sendMessageToTarget",
          params: { sessionId: "child", message },
          sessionId: "page",
        }),
      );
    await vi.waitFor(() => expect(replies).toHaveLength(shapes.length));
    expect(replies).toEqual(
      shapes.map((_, index) => ({
        id: index + 1,
        sessionId: "page",
        error: { code: -32000, message: "Invalid nested CDP message." },
      })),
    );
    expect(f.send, String(agentConnectionId)).not.toHaveBeenCalled();
  }
});

it("treats a connection's auto-attach on an alias of the browser root as the root's", async () => {
  const f = await fixture();
  const socket = await f.connect();
  socket.send(JSON.stringify({ id: 1, method: "Target.attachToBrowserTarget" }));
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
  f.emit(Buffer.from(JSON.stringify({ id: 1, result: { sessionId: "alias-1" } })));
  const root = {
    id: 2,
    method: "Target.setAutoAttach",
    params: { autoAttach: true, flatten: true },
    sessionId: "alias-1",
  };
  socket.send(JSON.stringify(root));
  const page = {
    id: 3,
    method: "Target.setAutoAttach",
    params: { autoAttach: true, flatten: true },
    sessionId: "page",
  };
  socket.send(JSON.stringify(page));
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(3));
  const sent = f.send.mock.calls.map(([frame]) => JSON.parse(String(frame)) as unknown);
  expect(sent[1]).toEqual(root);
  expect(sent[2]).toEqual({
    ...page,
    params: {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: false,
      filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
    },
  });
});

it("refuses chrome-extension: and URL-obfuscated extension navigations for a connection before reaching the browser (2a, M4)", async () => {
  const f = await fixture();
  const socket = await f.connect(
    f.tickets.issue({ ...claims, facts: { ...claims.facts, agentConnectionId: "external" } }),
  );
  const replies: Record<string, unknown>[] = [];
  socket.on("message", (data) => replies.push(JSON.parse(String(data)) as Record<string, unknown>));
  const extId = "abcdefghijklmnopabcdefghijklmnop";
  const extUrl = `chrome-extension://${extId}/popup.html`;
  const candidates = [
    extUrl,
    `chrome-ex\ttension://${extId}/options.html`,
    `\u0001chrome-extension://${extId}/options.html`,
    `  ChRoMe-ExTeNsIoN://${extId}/options.html`,
    `view-source:chrome-extension://${extId}/options.html`,
  ];
  let nextId = 1;
  for (const url of candidates) {
    socket.send(
      JSON.stringify({ id: nextId++, method: "Page.navigate", params: { url }, sessionId: "page" }),
    );
    socket.send(JSON.stringify({ id: nextId++, method: "Target.createTarget", params: { url } }));
  }
  socket.send(
    JSON.stringify({
      id: nextId++,
      method: "Target.sendMessageToTarget",
      params: {
        sessionId: "child",
        message: JSON.stringify({ id: 9, method: "Page.navigate", params: { url: extUrl } }),
      },
      sessionId: "page",
    }),
  );
  await vi.waitFor(() => expect(replies).toHaveLength(candidates.length * 2 + 1));
  for (const reply of replies) {
    expect(reply).toMatchObject({
      error: {
        code: -32000,
        message: "CDP navigation is limited to HTTP and HTTPS URLs without embedded credentials.",
      },
    });
  }
  expect(f.send).not.toHaveBeenCalled();
});
