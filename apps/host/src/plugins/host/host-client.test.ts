import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { frame, headers, lastFrame } from "@opensteer/plugin-host/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginHostClient } from "./host-client.js";
import { PluginHostError } from "./host-error.js";
import type { HostLease } from "./host-process.js";
import * as transport from "./host-transport.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

function serve(status: number, body: unknown, own: Record<string, string> = {}) {
  return listen((request, response) => {
    request.resume();
    response.writeHead(status, { "content-type": "application/json", ...own });
    response.end(JSON.stringify(body));
  });
}

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A host that hands out the given URLs in turn and records what happens to each lease. */
function host(...urls: string[]) {
  const events: string[] = [];
  const leases: AbortController[] = [];
  const check = vi.fn<HostLease["check"]>(async () => {});
  const codeLingers = vi.fn<HostLease["codeLingers"]>();
  return {
    events,
    leases,
    check,
    codeLingers,
    lease(): Promise<HostLease> {
      const url = urls[leases.length];
      if (url === undefined) throw new Error("No host left");
      const lost = new AbortController();
      const index = leases.push(lost);
      events.push(`lease ${index}`);
      return Promise.resolve({
        url,
        token: "token",
        lost: lost.signal,
        check,
        answered: () => {},
        codeLingers,
        release: () => events.push(`release ${index}${lost.signal.aborted ? " after loss" : ""}`),
      });
    },
  };
}

const call = { build: "b".repeat(64), caller: null, context: context() };
const healthy = { ok: true, workerdVersion: "1" };

describe("the plugin host client", () => {
  it("reports an interrupted preparation without replaying the request", async () => {
    const url = await serve(503, { ok: false, error: "Please try publishing again." });
    const worker = host(url, url);
    await expect(
      new PluginHostClient(worker).prepare("notes", call.build, "prepare"),
    ).rejects.toMatchObject({
      kind: "prepare-interrupted",
      message: "Please try publishing again.",
    });
    expect(worker.leases).toHaveLength(1);
  });

  const message = { id: "m", method: "skills/list" };
  const rpcError = {
    jsonrpc: "2.0",
    id: "m",
    error: { code: -32601, message: "Method not found" },
  };
  it.each([400, 500])("preserves a JSON-RPC error on HTTP %i", async (status) => {
    const client = new PluginHostClient(host(await serve(status, rpcError)));
    await expect(client.mcp("notes", call, message)).resolves.toEqual(rpcError);
  });
  it.each([
    { ...rpcError, id: "another" },
    { ...rpcError, result: {} },
    { ...rpcError, error: { code: "bad" } },
  ])("rejects an invalid error body", async (body) => {
    const client = new PluginHostClient(host(await serve(400, body)));
    await expect(client.mcp("notes", call, message)).rejects.toMatchObject({ kind: "plugin" });
  });
  it.each(["BuildReplaced", "PluginRemoved"])(
    "keeps a dispatched write unknown after %s",
    async (reason) => {
      const url = await serve(
        410,
        { ok: false, error: { reason, message: "Invocation ended" } },
        { [headers.ended]: "1" },
      );
      const client = new PluginHostClient(host(url, url));
      await expect(client.mcp("notes", call, message)).rejects.toMatchObject({
        kind: "interrupted",
      });
      await expect(client.wake("notes", "build", "wake")).rejects.toMatchObject({
        kind: "interrupted",
      });
    },
  );
  it("reads a plugin's own 410 as its answer, not as the host ending the call", async () => {
    const url = await serve(410, {
      ok: false,
      error: { reason: "PluginRemoved", message: "The plugin was removed." },
    });
    const client = new PluginHostClient(host(url));
    await expect(client.mcp("notes", call, message)).rejects.toMatchObject({
      kind: "plugin",
      message: expect.stringContaining("The plugin's MCP endpoint answered 410"),
    });
  });
  it.each([
    ["ECONNREFUSED", "connection"],
    ["ECONNREFUSED", "exit"],
    ["ECONNRESET", "connection"],
    ["ECONNRESET", "exit"],
  ])(
    "resends an unsent request once after %s during connect with the %s failure observed first",
    async (code, first) => {
      const fake = host("http://dead", await serve(200, healthy));
      const connecting = Promise.withResolvers<void>();
      const connection = Promise.withResolvers<Response>();
      const checking = Promise.withResolvers<void>();
      const checked = Promise.withResolvers<void>();
      vi.spyOn(transport, "hostFetch").mockImplementationOnce(() => {
        connecting.resolve();
        return connection.promise;
      });
      fake.check.mockImplementation(() => {
        checking.resolve();
        return checked.promise;
      });
      const answer = new PluginHostClient(fake).health();
      await connecting.promise;
      const refused = () =>
        connection.reject(
          new transport.HostConnectionError("could not connect", {
            cause: Object.assign(new Error(), { code }),
          }),
        );
      const ended = () => fake.leases[0]!.abort(new Error("ended"));
      if (first === "connection") {
        refused();
        await checking.promise;
        expect(fake.events).toEqual(["lease 1"]);
        ended();
        checked.resolve();
      } else {
        ended();
        refused();
      }
      await expect(answer).resolves.toEqual(healthy);
      expect(fake.check).toHaveBeenCalledTimes(first === "exit" ? 0 : 1);
      expect(fake.events).toEqual(["lease 1", "release 1 after loss", "lease 2", "release 2"]);
    },
  );

  it("sends nothing to a host already lost when the lease arrives", async () => {
    const stale = vi.fn<RequestListener>();
    const fake = host(await listen(stale), await serve(200, healthy));
    const answer = new PluginHostClient(fake).health();
    fake.leases[0]!.abort(new Error("ended"));
    await expect(answer).resolves.toEqual(healthy);
    expect(stale).not.toHaveBeenCalled();
    expect(fake.events).toEqual(["lease 1", "release 1 after loss", "lease 2", "release 2"]);
  });

  it("stops after a second failure to connect, even when both hosts exited", async () => {
    const dead = `http://127.0.0.1:${await freePort()}`;
    const fake = host(dead, dead);
    const lease = fake.lease;
    fake.lease = () => {
      const current = lease();
      fake.leases.at(-1)!.abort(new Error("ended"));
      return current;
    };
    await expect(new PluginHostClient(fake).health()).rejects.toMatchObject({
      kind: "not-started",
    });
    expect(fake.events).toEqual([
      "lease 1",
      "release 1 after loss",
      "lease 2",
      "release 2 after loss",
    ]);
  });

  it("does not resend an unsent request if the same process is still up", async () => {
    const fake = host(`http://127.0.0.1:${await freePort()}`);
    await expect(new PluginHostClient(fake).health()).rejects.toMatchObject({
      kind: "not-started",
      cause: { code: "ECONNREFUSED" },
    });
    expect(fake.check).toHaveBeenCalledOnce();
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it("knows a deadline during the check after refusal left the request unsent", async () => {
    const deadline = new AbortController();
    const reason = new DOMException("deadline", "TimeoutError");
    const fake = host(`http://127.0.0.1:${await freePort()}`);
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    fake.check.mockImplementation(async (signal) => {
      deadline.abort(reason);
      signal!.throwIfAborted();
    });
    await expect(new PluginHostClient(fake).health()).rejects.toMatchObject({
      kind: "not-started",
      cause: reason,
    });
    expect(fake.check).toHaveBeenCalledOnce();
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it("does not replay a request that reached the server before a reset", async () => {
    const seen = Promise.withResolvers<string>();
    const fake = host(
      await listen((request) => {
        let body = "";
        request.setEncoding("utf8").on("data", (part) => {
          body += part;
        });
        request.once("end", () => {
          seen.resolve(body);
          request.socket.resetAndDestroy();
        });
      }),
    );
    const client = new PluginHostClient(fake);
    const sent = client.serve("p", call, { path: "/write", method: "POST", body: "once" });
    await expect(seen.promise).resolves.toBe("once");
    await expect(sent).rejects.toMatchObject({ kind: "interrupted" });
    expect(fake.events).toEqual(["lease 1", "release 1"]);
    expect(fake.check).toHaveBeenCalledOnce();
    // The host gave no answer: plugin code may run on in it.
    expect(fake.codeLingers).toHaveBeenCalledOnce();
  });

  it.each(["content-length", "chunked"])(
    "drains the complete %s answer when the exit is heard before the response is read",
    async (framing) => {
      const fake = host(
        await listen((request, response) => {
          request.resume();
          if (framing === "content-length") response.setHeader("content-length", 6);
          response.write("abc");
          response.end("def", () => fake.leases[0]!.abort(new Error("ended")));
        }),
      );
      const answer = await new PluginHostClient(fake).serve("p", call, {
        path: "/read",
        method: "GET",
      });
      await expect(answer.text()).resolves.toBe("abcdef");
      expect(fake.events).toEqual(["lease 1", "release 1 after loss"]);
    },
  );

  it.each(["content-length", "chunked"])(
    "reports a truncated %s body as interrupted without replay",
    async (framing) => {
      const fake = host(
        await listen((request, response) => {
          request.resume();
          if (framing === "content-length") response.setHeader("content-length", 6);
          response.write("abc", () => response.destroy());
        }),
      );
      const answer = await new PluginHostClient(fake).serve("p", call, {
        path: "/read",
        method: "GET",
      });
      await expect(answer.text()).rejects.toMatchObject({ kind: "interrupted" });
      expect(fake.events).toEqual(["lease 1", "release 1"]);
      expect(fake.check).toHaveBeenCalledOnce();
      // The worker cut its own answer; its health answer says whether it left code running.
      expect(fake.codeLingers).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["whole", true],
    ["ended cleanly before its end frame", false],
  ])("reads a framed body %s", async (_, whole) => {
    const bytes = Buffer.concat([
      frame(new TextEncoder().encode("abc")),
      frame(new TextEncoder().encode("def")),
      ...(whole ? [lastFrame] : []),
    ]);
    const fake = host(
      await listen((request, response) => {
        request.resume();
        response.setHeader(headers.framed, "1");
        // Split across writes so that a frame and its length arrive in pieces.
        response.write(bytes.subarray(0, 2));
        response.write(bytes.subarray(2, 9));
        response.end(bytes.subarray(9));
      }),
    );
    const answer = await new PluginHostClient(fake).serve("p", call, {
      path: "/read",
      method: "GET",
    });
    expect(answer.headers.has(headers.framed)).toBe(false);
    if (whole) await expect(answer.text()).resolves.toBe("abcdef");
    else {
      await expect(answer.text()).rejects.toMatchObject({
        kind: "interrupted",
        message: expect.stringContaining("The plugin's answer was cut short."),
      });
      // A cut is the worker's own answer: the probe it starts reads whether code runs on.
      expect(fake.check).toHaveBeenCalledOnce();
    }
    expect(fake.codeLingers).not.toHaveBeenCalled();
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it("marks the host when an answer says plugin code runs on in it", async () => {
    const fake = host(await serve(200, healthy, { [headers.lingering]: "1" }));
    await new PluginHostClient(fake).health();
    expect(fake.codeLingers).toHaveBeenCalledOnce();
  });

  it("does not send a streamed body twice", async () => {
    const fake = host(`http://127.0.0.1:${await freePort()}`);
    const client = new PluginHostClient(fake);
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("once"));
        controller.close();
      },
    });
    await expect(
      client.serve("p", call, { path: "/upload", method: "POST", body }),
    ).rejects.toMatchObject({ kind: "not-started", message: "The plugin host was not listening" });
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it("keeps an early answer and stops the unfinished upload", async () => {
    const stopped = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("part"));
      },
      cancel: () => stopped.resolve(),
    });
    const fake = host(
      await listen((request, response) => {
        request.once("data", () => response.writeHead(413).end("too large"));
      }),
    );
    const answer = await new PluginHostClient(fake).serve("p", call, {
      path: "/upload",
      method: "POST",
      body,
    });
    expect(answer.status).toBe(413);
    expect(await answer.text()).toBe("too large");
    await stopped.promise;
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it.each(["signal", "body"])("releases a paused response on %s cancellation", async (how) => {
    const closed = Promise.withResolvers<void>();
    const fake = host(
      await listen((request, response) => {
        request.resume();
        response.once("close", closed.resolve);
        response.write("first");
      }),
    );
    const controller = new AbortController();
    const answer = await new PluginHostClient(fake).serve(
      "p",
      call,
      { path: "/stream", method: "GET" },
      { signal: controller.signal },
    );
    expect(fake.events).toEqual(["lease 1"]);
    if (how === "body") await answer.body!.cancel();
    else controller.abort(new Error("cancelled"));
    await closed.promise;
    expect(fake.events).toEqual(["lease 1", "release 1"]);
    if (how === "signal") await expect(answer.text()).rejects.toBe(controller.signal.reason);
    expect(fake.check).not.toHaveBeenCalled();
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it.each(["body", "signal"])(
    "tells the worker to stop a call whose answer is dropped by %s cancellation after its headers",
    async (how) => {
      const stopped = Promise.withResolvers<unknown>();
      const paths: string[] = [];
      const url = await listen((request, response) => {
        paths.push(request.url!);
        if (request.url === "/__host/stop-call") {
          let body = "";
          request.setEncoding("utf8").on("data", (part) => {
            body += part;
          });
          request.once("end", () => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true }));
            stopped.resolve(JSON.parse(body));
          });
          return;
        }
        request.resume();
        response.write("first");
      });
      const controller = new AbortController();
      const answer = await new PluginHostClient(host(url, url)).serve(
        "p",
        call,
        { path: "/stream", method: "GET" },
        { signal: controller.signal },
      );
      if (how === "body") await answer.body!.cancel();
      else controller.abort(new Error("cancelled"));
      await expect(stopped.promise).resolves.toEqual({ invocation: "inv" });
      expect(paths).toEqual(["/stream", "/__host/stop-call"]);
    },
  );

  it("does not stop a call whose answer was read whole", async () => {
    const paths: string[] = [];
    const url = await listen((request, response) => {
      paths.push(request.url!);
      request.resume();
      response.end("whole");
    });
    const controller = new AbortController();
    const worker = host(url, url);
    const answer = await new PluginHostClient(worker).serve(
      "p",
      call,
      { path: "/read", method: "GET" },
      { signal: controller.signal },
    );
    expect(await answer.text()).toBe("whole");
    controller.abort(new Error("late"));
    // A stop would lease the host again at once.
    expect(worker.events).toEqual(["lease 1", "release 1"]);
    expect(paths).toEqual(["/read"]);
  });

  it("tells a refusal from a plugin failure and from an answer out of shape", async () => {
    const refusing = new PluginHostClient(host(await serve(409, { error: "Not active" })));
    await expect(refusing.health()).rejects.toEqual(new PluginHostError("refused", "Not active"));
    const failing = new PluginHostClient(host(await serve(500, { error: "It broke" })));
    await expect(failing.health()).rejects.toMatchObject({ kind: "plugin", message: "It broke" });
    const odd = new PluginHostClient(host(await serve(200, { ok: "yes" })));
    await expect(odd.health()).rejects.toMatchObject({
      kind: "plugin",
      message: "The plugin host answered /__host/health out of shape",
    });
  });
});

function context() {
  return {
    invocation: "inv",
    via: "home",
    reference: null,
    kind: "internal",
    name: "test",
  } as const;
}
