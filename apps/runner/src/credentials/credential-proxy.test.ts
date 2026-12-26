import { createHostTransport } from "@opensteer/runner-client";
import {
  ignoreForeignTestRequest,
  probeTestServer,
} from "@opensteer/shared/test-support/serverProbes";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import {
  allClosed,
  connectionRefused,
  holdHttpConnections,
  holdRefusedConnection,
  observeClose,
  settleWithin,
  writeTransportCloseReport,
} from "@opensteer/shared/test-support/httpServer";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CredentialProxy } from "./credential-proxy.js";

/*
 * Ways an engine-facing credential proxy can leak or overreach:
 * - the engine's local secret reaches the Host, or the Host token reaches the engine;
 * - a stream is buffered until it ends, so MCP's server-sent events stall;
 * - a missing or wrong secret, an unknown route, CONNECT, an absolute-form target
 *   or an unexpected method is forwarded anyway;
 * - an upstream redirect is followed, or its Location handed to the engine;
 * - an oversized body is forwarded;
 * - a refreshed Host token is ignored in favour of the one captured at start;
 * - revocation leaves new calls or an open stream working;
 * - a closed proxy still answers;
 * - cookies or hop-by-hop headers cross, while MCP session headers do not;
 * - unbounded concurrent calls;
 * - an upstream that fails partway through a body reads as a complete reply;
 * - a closed proxy keeps an idle, half-sent or never-used connection, or a
 *   call still waiting on the Host;
 * - a refused CONNECT is answered and left for its peer to end, and a peer
 *   that never does keeps the close waiting;
 * - a close while the proxy is starting leaves it listening;
 * - it closes an idle connection just as the engine sends its next call on it.
 */
describe("credential proxy", () => {
  const servers: Server[] = [];
  const proxies: CredentialProxy[] = [];
  const closeCases: Record<string, unknown>[] = [];

  afterAll(async () => {
    await writeTransportCloseReport("credential-proxy", closeCases);
  });

  afterEach(async () => {
    for (const proxy of proxies.splice(0)) await proxy.close();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  interface Seen {
    readonly method: string;
    readonly url: string;
    readonly headers: IncomingMessage["headers"];
    readonly body: string;
  }

  async function upstream(
    handler: (request: IncomingMessage, response: import("node:http").ServerResponse) => void,
  ) {
    const seen: Seen[] = [];
    const server = createServer((request, response) => {
      if (ignoreForeignTestRequest(request, response, (path) => path === "/internal/v1/mcp"))
        return;
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          body: Buffer.concat(chunks).toString("utf8"),
          headers: request.headers,
          method: request.method ?? "",
          url: request.url ?? "",
        });
        handler(request, response);
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await probeTestServer(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No upstream address");
    return { origin: `http://127.0.0.1:${address.port}`, seen };
  }

  async function proxyFor(origin: string, token: { current: string }, maxCalls?: number) {
    const proxy = new CredentialProxy({
      ...(maxCalls ? { maxCalls } : {}),
      maxBodyBytes: 1_024,
      routes: {
        "agent-tools": { token: () => token.current },
      },
      hostTransport: createHostTransport({ mode: "development", hostOrigin: new URL(origin) }),
    });
    proxies.push(proxy);
    return { proxy, ...(await proxy.start()) };
  }

  it("forwards with the Host token and never passes the engine's secret on", async () => {
    const host = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-1" });
      response.end('{"jsonrpc":"2.0","id":1,"result":{}}');
    });
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    expect(urls["agent-tools"]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
    expect(secret).not.toContain("host-token");

    const response = await fetch(urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        cookie: "session=steal",
        "mcp-protocol-version": "2025-06-18",
        "mcp-session-id": "s-1",
      },
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBe("s-1");
    expect(await response.json()).toEqual({ id: 1, jsonrpc: "2.0", result: {} });
    expect(host.seen).toHaveLength(1);
    const [forwarded] = host.seen;
    expect(forwarded!.url).toBe("/internal/v1/mcp");
    expect(forwarded!.headers.authorization).toBe("Bearer host-token");
    expect(forwarded!.headers["mcp-session-id"]).toBe("s-1");
    expect(forwarded!.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(forwarded!.headers.cookie).toBeUndefined();
    expect(JSON.stringify(forwarded!.headers)).not.toContain(secret);
  });

  it("ignores a legacy pending header and keeps independent tools available across reuse", async () => {
    const host = await upstream((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        "x-opensteer-request-pending": "1",
      });
      response.end('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}');
    });
    const { proxy, secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const call = async (name: string) => {
      const response = await fetch(urls["agent-tools"], {
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: {} },
        }),
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        method: "POST",
      });
      expect(response.headers.get("x-opensteer-request-pending")).toBeNull();
      expect(await response.json()).toMatchObject({ result: { content: [] } });
    };
    await call("access_request");
    await call("show_to_person");
    proxy.suspend();
    proxy.resume();
    await call("opensteer_task_list");
    expect(host.seen).toHaveLength(3);
  });

  it("relays a server-sent event stream as it arrives", async () => {
    let finish!: () => void;
    const host = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      finish = () => response.end("data: last\n\n");
    });
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const response = await fetch(urls["agent-tools"], {
      headers: { accept: "text/event-stream", authorization: `Bearer ${secret}` },
    });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("data: first");
    finish();
    let rest = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      rest += new TextDecoder().decode(next.value);
    }
    expect(rest).toContain("data: last");
  });

  it("breaks the engine's connection when the Host fails partway through a body", async () => {
    const host = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"jsonrpc":"2.0","id":1,"result":{"partial":');
      setTimeout(() => response.socket?.destroy(), 20);
    });
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const response = await fetch(urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
  });

  it("never says it will close a connection the engine may still use", async () => {
    const { origin } = await upstream((_request, response) => response.end("{}"));
    const { secret, urls } = await proxyFor(origin, { current: "host-token" });
    const answer = await fetch(urls["agent-tools"], {
      body: "{}",
      headers: { authorization: `Bearer ${secret}` },
      method: "POST",
    });
    await answer.text();
    // Node announces here after how many idle seconds it closes the connection.
    expect(answer.headers.get("keep-alive")).toBeNull();
    expect(answer.headers.get("connection")).toBe("keep-alive");
  });

  it("refuses a missing or wrong secret without contacting the Host", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const missing = await fetch(urls["agent-tools"], { body: "{}", method: "POST" });
    const wrong = await fetch(urls["agent-tools"], {
      body: "{}",
      headers: { authorization: `Bearer ${secret}x` },
      method: "POST",
    });
    expect([missing.status, wrong.status]).toEqual([401, 401]);
    expect(host.seen).toEqual([]);
  });

  it("refuses unknown routes, unexpected methods, CONNECT and absolute-form targets", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const authorization = `Bearer ${secret}`;
    const base = new URL(urls["agent-tools"]);
    const unknown = await fetch(new URL("/elsewhere", base), {
      headers: { authorization },
    });
    const retiredRoute = await fetch(
      urls["agent-tools"].replace(/agent-tools$/u, "integration-tools"),
      {
        headers: { authorization },
      },
    );
    expect(retiredRoute.status).toBe(404);
    const put = await fetch(urls["agent-tools"], {
      body: "{}",
      headers: { authorization },
      method: "PUT",
    });
    const raw = (line: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(Number(base.port), "127.0.0.1", () => {
          socket.write(`${line}\r\nHost: 127.0.0.1\r\nAuthorization: ${authorization}\r\n\r\n`);
        });
        let reply = "";
        socket.on("data", (chunk) => {
          reply += chunk.toString("utf8");
          socket.end();
        });
        socket.on("end", () => resolve(reply));
        socket.on("error", reject);
      });
    const tunnel = await raw(`CONNECT ${new URL(host.origin).host} HTTP/1.1`);
    const absolute = await raw(`GET ${host.origin}/internal/v1/mcp HTTP/1.1`);
    expect(unknown.status).toBe(404);
    expect(put.status).toBe(405);
    expect(tunnel).toMatch(/^HTTP\/1\.1 4\d\d/u);
    expect(absolute).toMatch(/^HTTP\/1\.1 4\d\d/u);
    expect(host.seen).toEqual([]);
  });

  it("does not follow an upstream redirect or reveal where it pointed", async () => {
    const host = await upstream((_request, response) => {
      response.writeHead(302, { location: "https://elsewhere.example/steal" });
      response.end();
    });
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const response = await fetch(urls["agent-tools"], {
      body: "{}",
      headers: { authorization: `Bearer ${secret}` },
      method: "POST",
      redirect: "manual",
    });
    expect(response.status).toBe(502);
    expect(response.headers.get("location")).toBeNull();
    expect(host.seen).toHaveLength(1);
  });

  it("refuses a body over its limit without forwarding it", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const response = await fetch(urls["agent-tools"], {
      body: "x".repeat(2_048),
      headers: { authorization: `Bearer ${secret}` },
      method: "POST",
    });
    expect(response.status).toBe(413);
    expect(host.seen).toEqual([]);
  });

  it("sends the Host token current at each call", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    const token = { current: "first" };
    const { secret, urls } = await proxyFor(host.origin, token);
    const call = () =>
      fetch(urls["agent-tools"], {
        body: "{}",
        headers: { authorization: `Bearer ${secret}` },
        method: "POST",
      }).then((response) => response.arrayBuffer());
    await call();
    token.current = "refreshed";
    await call();
    expect(host.seen.map(({ headers }) => headers.authorization)).toEqual([
      "Bearer first",
      "Bearer refreshed",
    ]);
    expect(host.seen.map(({ url }) => url)).toEqual(["/internal/v1/mcp", "/internal/v1/mcp"]);
  });

  it("awaits async on-demand token renewal on each upstream call (Y2)", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    let calls = 0;
    const proxy = new CredentialProxy({
      routes: {
        "agent-tools": {
          token: async () => {
            calls += 1;
            return `renewed-${calls}`;
          },
        },
      },
      hostTransport: createHostTransport({ mode: "development", hostOrigin: new URL(host.origin) }),
    });
    proxies.push(proxy);
    const { secret, urls } = await proxy.start();
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(urls["agent-tools"], {
        body: "{}",
        headers: { authorization: `Bearer ${secret}` },
        method: "POST",
      });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect(host.seen.map(({ headers }) => headers.authorization)).toEqual([
      "Bearer renewed-1",
      "Bearer renewed-2",
    ]);
  });

  it("refuses new calls and cuts open streams once revoked", async () => {
    const host = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: open\n\n");
    });
    const { proxy, secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const stream = await fetch(urls["agent-tools"], {
      headers: { accept: "text/event-stream", authorization: `Bearer ${secret}` },
    });
    const reader = stream.body!.getReader();
    await reader.read();
    proxy.revoke();
    await expect(
      (async () => {
        for (;;) if ((await reader.read()).done) return "ended";
      })(),
    ).resolves.toBe("ended");
    const after = await fetch(urls["agent-tools"], {
      body: "{}",
      headers: { authorization: `Bearer ${secret}` },
      method: "POST",
    });
    expect(after.status).toBe(403);
    expect(host.seen).toHaveLength(1);
  });

  it("stops answering once closed", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    const { proxy, secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    await proxy.close();
    await expect(
      fetch(urls["agent-tools"], {
        body: "{}",
        headers: { authorization: `Bearer ${secret}` },
        method: "POST",
      }),
    ).rejects.toThrow();
  });

  it("ends a call still waiting on the Host and every held connection once closed", async () => {
    const host = await upstream(() => undefined);
    const { proxy, secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const port = Number(new URL(urls["agent-tools"]).port);
    const waiting = fetch(urls["agent-tools"], {
      body: "{}",
      headers: { authorization: `Bearer ${secret}` },
      method: "POST",
    }).then(
      (response) => response.status,
      () => "connection ended",
    );
    await expect.poll(() => host.seen.length).toBe(1);
    const held = await holdHttpConnections(port);

    const closed = await observeClose(proxy.close());
    const everyConnectionClosed = await allClosed(held);
    const waitingCall = await waiting;
    const listenerRefused = await connectionRefused(port);
    closeCases.push({
      name: "close ends a waiting call and held connections",
      close: closed,
      waitingCall,
      connections: held.map((connection) => connection.report()),
      listenerRefused,
    });

    expect(closed.settled).toBe("closed");
    expect(waitingCall).toBe(502);
    expect(everyConnectionClosed).toBe(true);
    expect(listenerRefused).toBe(true);
  }, 30_000);

  it("refuses a tunnel without waiting on the peer that asked for it", async () => {
    const host = await upstream((_request, response) => response.end("{}"));
    const { proxy, urls } = await proxyFor(host.origin, { current: "host-token" });
    const port = Number(new URL(urls["agent-tools"]).port);
    const refused = await holdRefusedConnection(
      port,
      "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n",
    );
    try {
      const closed = await observeClose(proxy.close());
      const peerStillHolding = !refused.connection.isClosed();
      closeCases.push({
        name: "refused tunnel whose peer never ends the connection",
        status: refused.status,
        peer: refused.connection.report(),
        close: closed,
        peerStillHolding,
      });

      expect(refused.status).toBe("HTTP/1.1 405 Method Not Allowed");
      expect(closed.settled).toBe("closed");
      expect(peerStillHolding).toBe(true);
    } finally {
      refused.connection.destroy();
    }
  }, 30_000);

  it("stops listening when it is closed while still starting", async () => {
    const proxy = new CredentialProxy({
      routes: {
        "agent-tools": { token: () => "host-token", path: "/mcp" },
      },
      hostTransport: createHostTransport({
        mode: "development",
        hostOrigin: new URL("http://127.0.0.1:9"),
      }),
    });
    proxies.push(proxy);
    const starting = settleWithin(proxy.start());
    const closing = observeClose(proxy.close());
    const [started, observed] = await Promise.all([starting, closing]);
    const listenerRefused =
      started.settled !== "fulfilled" ||
      (await connectionRefused(Number(new URL(started.value.urls["agent-tools"]).port)));
    closeCases.push({
      name: "close during startup",
      started: started.settled === "fulfilled" ? started.value.urls["agent-tools"] : started,
      close: observed,
      listenerRefused,
    });

    expect(started.settled).not.toBe("still waiting");
    expect(observed.settled).toBe("closed");
    expect(listenerRefused).toBe(true);
  }, 30_000);

  it("matches explicit MCP cancellations by session and typed id even with every slot held", async () => {
    const replies: (() => void)[] = [];
    const host = await upstream((_request, response) => {
      const message = JSON.parse(host.seen.at(-1)!.body);
      if (message.method === "tools/call") replies.push(() => response.end("{}"));
      else response.writeHead(202).end();
    });
    const { proxy, secret, urls } = await proxyFor(host.origin, { current: "host-token" }, 3);
    const cancelled = vi.fn();
    proxy.observeMcpCall = (name, meta) => () => cancelled(name, meta);
    const post = (session: string, message: object, signal?: AbortSignal) =>
      fetch(urls["agent-tools"], {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "mcp-session-id": session,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        ...(signal ? { signal } : {}),
      });
    const call = (id: number | string, callId: string) => ({
      method: "tools/call",
      id,
      params: { name: "read", _meta: { callId }, arguments: {} },
    });
    const cancel = (requestId: number | string) => ({
      method: "notifications/cancelled",
      params: { requestId },
    });
    const disconnected = new AbortController();
    const first = post("a", call(1, "first"));
    const second = post("a", call("1", "second"), disconnected.signal).catch(() => null);
    const third = post("b", call(1, "third"));
    await expect.poll(() => replies.length).toBe(3);
    expect((await post("a", call(2, "refused"))).status).toBe(503);
    cancelled.mockImplementationOnce(() => {
      throw new Error("Observer failed");
    });
    expect((await post("a", cancel(1))).status).toBe(202);
    await post("a", cancel(1));
    expect(cancelled.mock.calls).toEqual([["read", { callId: "first" }]]);
    disconnected.abort();
    await second;
    expect(cancelled).toHaveBeenCalledOnce();
    await post("a", cancel("1"));
    expect(cancelled).toHaveBeenLastCalledWith("read", { callId: "second" });
    for (const release of replies) release();
    await Promise.all([first, third]);
    await post("b", cancel(1));
    expect(cancelled).toHaveBeenCalledTimes(2);

    const abandoned = post("a", call(2, "abandoned")).catch(() => null);
    await expect.poll(() => replies.length).toBe(4);
    proxy.suspend();
    proxy.resume();
    await abandoned;
    expect(proxy.observeMcpCall).toBeUndefined();
    proxy.observeMcpCall = () => () => cancelled("new run");
    await post("a", cancel(2));
    expect(cancelled).toHaveBeenCalledTimes(2);
  });

  it("bounds concurrent calls", async () => {
    const held: (() => void)[] = [];
    const host = await upstream((_request, response) => {
      held.push(() => response.end("{}"));
    });
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" }, 2);
    const call = () =>
      new Promise<number>((resolve, reject) => {
        const target = new URL(urls["agent-tools"]);
        const outgoing = httpRequest(
          {
            agent: false,
            headers: { authorization: `Bearer ${secret}`, "content-length": 2 },
            host: "127.0.0.1",
            method: "POST",
            path: target.pathname,
            port: Number(target.port),
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        outgoing.on("error", reject);
        outgoing.end("{}");
      });
    const first = call();
    const second = call();
    await expect.poll(() => held.length).toBe(2);
    expect(await call()).toBe(503);
    for (const release of held) release();
    expect(await Promise.all([first, second])).toEqual([200, 200]);
  });

  it("reports unreachable as not reached, but preserves outcome_unknown on POST replyLost and gateway failures", async () => {
    // 1. Unreachable (closed loopback port -> definite non-delivery)
    const closedProbe = createServer();
    closedProbe.listen(0, "127.0.0.1");
    await once(closedProbe, "listening");
    const closedAddr = closedProbe.address();
    if (!closedAddr || typeof closedAddr === "string") throw new Error("No closed probe address");
    await new Promise<void>((resolve, reject) =>
      closedProbe.close((error) => (error ? reject(error) : resolve())),
    );
    const closed = await proxyFor(`http://127.0.0.1:${closedAddr.port}`, { current: "host-token" });
    const unreachableResponse = await fetch(closed.urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: { authorization: `Bearer ${closed.secret}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(unreachableResponse.status).toBe(502);
    const unreachableBody = (await unreachableResponse.json()) as {
      error: { code: number; message: string; data?: { code?: string } };
    };
    expect(unreachableBody.error.message).toBe("The Host could not be reached.");
    expect(unreachableBody.error.data).toBeUndefined();

    // 2. replyLost on POST (Host accepts request then drops socket before replying)
    const dropHost = await upstream((request) => {
      request.socket.destroy();
    });
    const dropProxy = await proxyFor(dropHost.origin, { current: "host-token" });
    const replyLostResponse = await fetch(dropProxy.urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: { authorization: `Bearer ${dropProxy.secret}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(replyLostResponse.status).toBe(502);
    const replyLostBody = (await replyLostResponse.json()) as {
      error: { code: number; message: string; data?: { code?: string } };
    };
    expect(replyLostBody.error.data?.code).toBe("outcome_unknown");
    expect(replyLostBody.error.message).toMatch(
      /connection was lost.*may have already taken effect/iu,
    );
    expect(replyLostBody.error.message).not.toContain("could not be reached");

    // 3. Gateway failure (502, 503, 504, 530) on POST -> outcome_unknown, never "could not be reached"
    for (const status of [502, 503, 504, 530]) {
      const gwHost = await upstream((_request, response) => {
        response.writeHead(status, { "content-type": "text/plain" });
        response.end("bad gateway");
      });
      const gwProxy = await proxyFor(gwHost.origin, { current: "host-token" });
      const gwResponse = await fetch(gwProxy.urls["agent-tools"], {
        body: '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
        headers: { authorization: `Bearer ${gwProxy.secret}`, "content-type": "application/json" },
        method: "POST",
      });
      expect(gwResponse.status, `gateway ${status}`).toBe(502);
      const gwBody = (await gwResponse.json()) as {
        error: { code: number; message: string; data?: { code?: string } };
      };
      expect(gwBody.error.data?.code, `gateway ${status}`).toBe("outcome_unknown");
      expect(gwBody.error.message, `gateway ${status}`).toMatch(
        /gateway failed.*may have already taken effect/iu,
      );
      expect(gwBody.error.message, `gateway ${status}`).not.toContain("could not be reached");
    }
  });

  it("hands on a call the Home refused before starting it, in the Home's own words", async () => {
    const refusal = '{"error":{"code":-32000,"message":"This one was not started"},"id":null}';
    const host = await upstream((_request, response) => {
      response.writeHead(429, { "content-type": "application/json" });
      response.end(refusal);
    });
    const proxy = await proxyFor(host.origin, { current: "host-token" });
    const response = await fetch(proxy.urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: { authorization: `Bearer ${proxy.secret}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(refusal);
  });

  it("translates HTTP 421 at the loopback boundary so built-in fetch never replays a POST", async () => {
    let receipts = 0;
    const host = await upstream((_request, response) => {
      receipts += 1;
      if (receipts === 1) {
        response.writeHead(421, { "content-type": "text/plain" });
        response.end("misdirected");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"jsonrpc":"2.0","id":1,"result":{"replayed":true}}');
    });
    const { secret, urls } = await proxyFor(host.origin, { current: "host-token" });
    const response = await fetch(urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(502);
    const body = (await response.json()) as {
      error: { code: number; message: string; data?: { code?: string } };
    };
    expect(body.error.data?.code).toBe("outcome_unknown");
    expect(body.error.message).toMatch(/421.*may have already taken effect/iu);
    expect(receipts).toBe(1);
    expect(host.seen).toHaveLength(1);
  });

  it("preserves outcome_unknown when revoked, suspended, or redirected after forwarding a POST", async () => {
    for (const action of ["revoke", "suspend"] as const) {
      let releaseHost: (() => void) | undefined;
      const arrived = Promise.withResolvers<void>();
      const host = await upstream((_request, response) => {
        arrived.resolve();
        releaseHost = () => response.end("{}");
      });
      const { proxy, secret, urls } = await proxyFor(host.origin, { current: "host-token" });
      const pending = fetch(urls["agent-tools"], {
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        method: "POST",
      });
      await arrived.promise;
      if (action === "revoke") proxy.revoke();
      else proxy.suspend();
      const response = await pending;
      releaseHost?.();
      expect(response.status, action).toBe(502);
      const body = (await response.json()) as {
        error: { code: number; message: string; data?: { code?: string } };
      };
      expect(body.error.data?.code, action).toBe("outcome_unknown");
      expect(body.error.message, action).toMatch(/may have already taken effect/iu);
    }

    const redirectHost = await upstream((_request, response) => {
      response.writeHead(303, { location: "https://elsewhere.example/next" });
      response.end();
    });
    const redirected = await proxyFor(redirectHost.origin, { current: "host-token" });
    const redirectResponse = await fetch(redirected.urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: {
        authorization: `Bearer ${redirected.secret}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(redirectResponse.status).toBe(502);
    const redirectBody = (await redirectResponse.json()) as {
      error: { code: number; message: string; data?: { code?: string } };
    };
    expect(redirectBody.error.data?.code).toBe("outcome_unknown");
    expect(redirectBody.error.message).toMatch(/redirect.*may have already taken effect/iu);
    expect(redirectBody.error.message).not.toContain("could not be reached");
  });

  it("keeps outcome_unknown across immediate suspend/resume and breaks revoked streamed POST mutations", async () => {
    // 1. Suspend + immediate resume while a POST is in flight on the Host
    let releaseSuspended: (() => void) | undefined;
    const arrived = Promise.withResolvers<void>();
    const suspendHost = await upstream((_request, response) => {
      arrived.resolve();
      releaseSuspended = () => response.end("{}");
    });
    const suspended = await proxyFor(suspendHost.origin, { current: "host-token" });
    const pending = fetch(suspended.urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: {
        authorization: `Bearer ${suspended.secret}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    await arrived.promise;
    suspended.proxy.suspend();
    suspended.proxy.resume();
    const suspendResponse = await pending;
    releaseSuspended?.();
    expect(suspendResponse.status).toBe(502);
    const suspendBody = (await suspendResponse.json()) as {
      error: { code: number; message: string; data?: { code?: string } };
    };
    expect(suspendBody.error.data?.code).toBe("outcome_unknown");
    expect(suspendBody.error.message).not.toContain("could not be reached");

    // 2. Revoking an open HTTP 200 SSE POST stream breaks the stream instead of ending cleanly
    const streamStarted = Promise.withResolvers<void>();
    const streamHost = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": keepalive\n\n");
      streamStarted.resolve();
    });
    const streamed = await proxyFor(streamHost.origin, { current: "host-token" });
    const streamResponse = await fetch(streamed.urls["agent-tools"], {
      body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pay","arguments":{}}}',
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${streamed.secret}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(streamResponse.status).toBe(200);
    await streamStarted.promise;
    const reading = streamResponse.text();
    streamed.proxy.revoke();
    await expect(reading).rejects.toThrow();
  });
});
